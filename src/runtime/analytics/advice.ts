import { createHash, randomBytes } from 'node:crypto';
import { mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { AdviceRecommendation, AnalyticsPreferences } from '../../shared/analytics';
import type { AdviceFeedbackEntry, AdviceFeedbackSummary, AdviceFeedbackVerdict, ProviderInsightsReport } from '../../shared/analytics-insights';
import { isProvider, type Provider } from '../../shared/providers';
import { object } from '../../shared/validation';
import { errorCode, json, localDirectory, readBoundedFile, unlinkWithRetry, writeAtomically } from '../files';
import { withFileLock } from '../locks';
import { redactCredentials } from '../private-text';
import { analyticsDirectory, analyticsDirectoryExists } from './index-store';
import { UsageInsightEngine } from './insights';

const maxFeedbackEntries = 100;
const maxFeedbackBytes = 128 * 1024;
const maxQuarantineFiles = 3;
const maxPromptSamples = 3;
const maxPromptSampleChars = 240;
const requestTimeoutMs = 30_000;
const maxResponseBytes = 256 * 1024;

const anthropicEndpoint = 'https://api.anthropic.com/v1/messages';
const defaultOpenAiEndpoint = 'https://api.openai.com/v1/chat/completions';

export interface ByokSecretProvider {
  get(): Promise<string | undefined>;
  set(value: string): Promise<void>;
  delete(): Promise<void>;
}

export interface AdvicePreviewResult {
  sealId: string;
  endpoint: string;
  bodyJson: string;
  sha256: string;
  metricCount: number;
  includesPromptSamples: boolean;
}

export interface AdviceSendResult {
  sealId: string;
  status: 'ok' | 'error' | 'invalidated';
  recommendations?: AdviceRecommendation[];
  error?: string;
}

export interface PrepareAdviceInput {
  provider: Provider;
  mode: 'advice' | 'optimizer';
  includePromptSamples: boolean;
  report: ProviderInsightsReport;
  preferences: AnalyticsPreferences;
  sourceRevision: number;
  promptSamples?: readonly string[];
}

interface PreparedAiInvocation {
  readonly sealId: string;
  readonly endpoint: string;
  readonly apiProvider: AnalyticsPreferences['advice']['provider'];
  readonly bodyBuffer: Buffer;
  readonly sha256: string;
  readonly consentGeneration: number;
  readonly sourceRevision: number;
  readonly provider: Provider;
  readonly mode: 'advice' | 'optimizer';
  readonly includesPromptSamples: boolean;
}

export type FetchLike = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: Buffer;
  signal: AbortSignal;
}) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const validCategories: readonly AdviceRecommendation['category'][] = [
  'cache', 'model-effort', 'workflow', 'context', 'tool-use',
];
const validVerdicts: readonly AdviceFeedbackVerdict[] = ['helpful', 'not-helpful', 'applied', 'snooze'];

export class AdviceOrchestrator {
  private readonly tokens = new Map<string, object>();
  private readonly sealed = new WeakMap<object, PreparedAiInvocation>();
  private consentGeneration = 1;
  private readonly insights: UsageInsightEngine;

  constructor(
    private readonly secrets: ByokSecretProvider,
    private readonly fetchImpl: FetchLike = defaultFetch,
    private readonly clock: () => number = Date.now,
  ) {
    this.insights = new UsageInsightEngine(clock);
  }

  invalidateConsent(): void {
    this.consentGeneration++;
    this.tokens.clear();
  }

  async hasApiKey(): Promise<boolean> {
    const key = await this.secrets.get();
    return Boolean(key && key.trim().length > 0);
  }

  prepare(input: PrepareAdviceInput): AdvicePreviewResult {
    const { advice } = input.preferences;
    if (!advice.enabled) {
      throw new Error('BYOK AI Advice is disabled in preferences.');
    }
    const model = advice.model.trim();
    if (!model) {
      throw new Error('Configure a BYOK model name before preparing an advice request.');
    }
    const endpoint = resolveAdviceEndpoint(advice);
    const metrics = this.insights.extractNumericMetrics(input.report);
    const samples = input.includePromptSamples
      ? sanitizePromptSamples(input.promptSamples ?? [])
      : [];
    const payload = buildApiPayload(advice.provider, model, advice.maxTokens, input.provider, input.mode, metrics, samples);
    const bodyJson = JSON.stringify(payload, null, 2);
    const bodyBuffer = Buffer.from(bodyJson, 'utf8');
    const sha256 = createHash('sha256').update(bodyBuffer).digest('hex');
    const sealId = randomBytes(16).toString('hex');
    const token = {};
    this.sealed.set(token, {
      sealId,
      endpoint,
      apiProvider: advice.provider,
      bodyBuffer,
      sha256,
      consentGeneration: this.consentGeneration,
      sourceRevision: input.sourceRevision,
      provider: input.provider,
      mode: input.mode,
      includesPromptSamples: samples.length > 0,
    });
    // Keep at most 4 active previews in memory.
    if (this.tokens.size >= 4) {
      const oldest = this.tokens.keys().next().value;
      if (oldest) this.tokens.delete(oldest);
    }
    this.tokens.set(sealId, token);
    return {
      sealId,
      endpoint,
      bodyJson,
      sha256,
      metricCount: Object.keys(metrics).length,
      includesPromptSamples: samples.length > 0,
    };
  }

  async send(sealId: string, preferences: AnalyticsPreferences, currentRevision: number): Promise<AdviceSendResult> {
    const token = this.tokens.get(sealId);
    if (!token) {
      return { sealId, status: 'invalidated', error: 'Preview seal was not found or has already been used.' };
    }
    this.tokens.delete(sealId);
    const invocation = this.sealed.get(token);
    if (!invocation) {
      return { sealId, status: 'invalidated', error: 'Preview seal is no longer valid.' };
    }
    if (!preferences.advice.enabled) {
      return { sealId, status: 'invalidated', error: 'BYOK AI Advice is disabled.' };
    }
    if (invocation.consentGeneration !== this.consentGeneration) {
      return { sealId, status: 'invalidated', error: 'Consent or BYOK settings changed after preview. Preview again before sending.' };
    }
    if (invocation.sourceRevision !== currentRevision) {
      return { sealId, status: 'invalidated', error: 'Analytics data changed after preview. Preview again before sending.' };
    }
    const verifiedHash = createHash('sha256').update(invocation.bodyBuffer).digest('hex');
    if (verifiedHash !== invocation.sha256) {
      return { sealId, status: 'invalidated', error: 'Sealed request integrity check failed.' };
    }

    const apiKey = (await this.secrets.get())?.trim();
    if (!apiKey) {
      return { sealId, status: 'error', error: 'No BYOK API key is configured in VS Code SecretStorage.' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    timer.unref?.();
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (invocation.apiProvider === 'anthropic') {
        headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else {
        headers.authorization = `Bearer ${apiKey}`;
      }
      const response = await this.fetchImpl(invocation.endpoint, {
        method: 'POST',
        headers,
        body: invocation.bodyBuffer,
        signal: controller.signal,
      });
      const text = (await response.text()).slice(0, maxResponseBytes);
      if (!response.ok) {
        return { sealId, status: 'error', error: `BYOK provider returned HTTP ${response.status}.` };
      }
      const recommendations = parseRecommendations(invocation.apiProvider, text, this.clock());
      if (!recommendations.length) {
        return { sealId, status: 'error', error: 'BYOK response did not contain any structured recommendations.' };
      }
      return { sealId, status: 'ok', recommendations };
    } catch {
      return { sealId, status: 'error', error: 'BYOK request failed or timed out.' };
    } finally {
      clearTimeout(timer);
    }
  }
}

export class AdviceFeedbackStore {
  private readonly file: string;
  private readonly lock: string;

  constructor(private readonly directory = analyticsDirectory(), private readonly clock: () => number = Date.now) {
    this.file = join(directory, 'advice-feedback.json');
    this.lock = join(directory, '.state.lock');
  }

  async load(): Promise<AdviceFeedbackEntry[]> {
    if (!await analyticsDirectoryExists(this.directory)) return [];
    return this.readEntries();
  }

  async record(entry: Omit<AdviceFeedbackEntry, 'recordedAt' | 'snoozeUntil'> & { snoozeDays?: number }): Promise<AdviceFeedbackSummary> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    return withFileLock(this.lock, async () => {
      const existing = await this.readEntries();
      const now = this.clock();
      const next: AdviceFeedbackEntry = {
        adviceId: entry.adviceId,
        provider: entry.provider,
        category: entry.category,
        verdict: entry.verdict,
        recordedAt: new Date(now).toISOString(),
        ...(entry.verdict === 'snooze' && {
          snoozeUntil: new Date(now + (entry.snoozeDays ?? 7) * 86_400_000).toISOString(),
        }),
        ...(entry.baselineCostPerTurn !== undefined && { baselineCostPerTurn: entry.baselineCostPerTurn }),
        ...(entry.baselineCacheHitRatio !== undefined && { baselineCacheHitRatio: entry.baselineCacheHitRatio }),
      };
      const filtered = existing.filter(item => !(item.adviceId === next.adviceId && item.provider === next.provider));
      filtered.unshift(next);
      const bounded = filtered.slice(0, maxFeedbackEntries);
      await writeAtomically(this.file, json({ schemaVersion: 1, entries: bounded }));
      return summarizeFeedback(bounded, now);
    }, { waitMs: 2000 });
  }

  async summary(current?: { provider: Provider; costPerTurn?: number; cacheHitRatio?: number }): Promise<AdviceFeedbackSummary> {
    const entries = await this.load();
    return summarizeFeedback(entries, this.clock(), current);
  }

  async clear(): Promise<boolean> {
    if (!await analyticsDirectoryExists(this.directory)) return false;
    return withFileLock(this.lock, async () => {
      try {
        await unlinkWithRetry(this.file);
        return true;
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return false;
        throw error;
      }
    }, { waitMs: 2000 });
  }

  private async readEntries(): Promise<AdviceFeedbackEntry[]> {
    try {
      const { bytes } = await readBoundedFile(this.file, { maxBytes: maxFeedbackBytes });
      const parsed = object(JSON.parse(bytes.toString('utf8')) as unknown);
      if (parsed?.schemaVersion === 1 && Array.isArray(parsed.entries)) {
        return parsed.entries.flatMap(parseFeedbackEntry).slice(0, maxFeedbackEntries);
      }
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return [];
    }
    await this.quarantine();
    return [];
  }

  private async quarantine(): Promise<void> {
    try {
      await rename(this.file, `${this.file}.corrupt-${this.clock()}`);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return;
    }
    const entries = await localDirectory(this.directory).catch(() => []);
    const stale = entries
      .filter(entry => entry.isFile() && /^advice-feedback\.json\.corrupt-\d{1,15}$/.test(entry.name))
      .map(entry => entry.name)
      .sort()
      .slice(0, -maxQuarantineFiles);
    for (const name of stale) {
      await unlinkWithRetry(join(this.directory, name)).catch(() => undefined);
    }
  }
}

function summarizeFeedback(
  entries: readonly AdviceFeedbackEntry[],
  now: number,
  current?: { provider: Provider; costPerTurn?: number; cacheHitRatio?: number },
): AdviceFeedbackSummary {
  const nowIso = new Date(now).toISOString();
  const snoozedIds = entries
    .filter(entry => entry.verdict === 'snooze' && (!entry.snoozeUntil || entry.snoozeUntil > nowIso))
    .map(entry => entry.adviceId);
  const applied = entries.filter(entry => entry.verdict === 'applied');
  const helpfulCount = entries.filter(entry => entry.verdict === 'helpful').length;

  let comparableDelta: AdviceFeedbackSummary['comparableDelta'];
  if (current) {
    const baseline = applied.find(entry => entry.provider === current.provider && entry.baselineCostPerTurn !== undefined &&
      entry.baselineCostPerTurn > 0 && current.costPerTurn !== undefined);
    if (baseline?.baselineCostPerTurn && current.costPerTurn !== undefined) {
      const before = baseline.baselineCostPerTurn;
      const after = current.costPerTurn;
      comparableDelta = {
        metric: 'Cost / turn (USD)',
        before: Math.round(before * 10_000) / 10_000,
        after: Math.round(after * 10_000) / 10_000,
        changePercent: Math.round(((after - before) / before) * 1000) / 10,
      };
    }
  }

  return {
    entries,
    appliedCount: applied.length,
    helpfulCount,
    snoozedIds,
    ...(comparableDelta && { comparableDelta }),
  };
}

function parseFeedbackEntry(raw: unknown): AdviceFeedbackEntry[] {
  const data = object(raw);
  if (!data) return [];
  const verdict = validVerdicts.find(v => v === data.verdict);
  const category = validCategories.find(c => c === data.category);
  if (typeof data.adviceId !== 'string' || !data.adviceId || data.adviceId.length > 128 ||
      !isProvider(data.provider) || !verdict || !category || typeof data.recordedAt !== 'string') return [];
  return [{
    adviceId: data.adviceId,
    provider: data.provider,
    category,
    verdict,
    recordedAt: data.recordedAt,
    ...(typeof data.snoozeUntil === 'string' && { snoozeUntil: data.snoozeUntil }),
    ...(typeof data.baselineCostPerTurn === 'number' && Number.isFinite(data.baselineCostPerTurn) &&
      { baselineCostPerTurn: data.baselineCostPerTurn }),
    ...(typeof data.baselineCacheHitRatio === 'number' && Number.isFinite(data.baselineCacheHitRatio) &&
      { baselineCacheHitRatio: data.baselineCacheHitRatio }),
  }];
}

function resolveAdviceEndpoint(advice: AnalyticsPreferences['advice']): string {
  if (advice.provider === 'anthropic') return anthropicEndpoint;
  if (advice.baseUrl) {
    const url = new URL(advice.baseUrl);
    if (url.protocol !== 'https:') throw new Error('BYOK endpoint must use HTTPS.');
    return url.href;
  }
  return defaultOpenAiEndpoint;
}

function sanitizePromptSamples(samples: readonly string[]): string[] {
  return samples
    .slice(0, maxPromptSamples)
    .map(sample => redactCredentials(sample).replace(/\s+/g, ' ').trim().slice(0, maxPromptSampleChars))
    .filter(sample => sample.length > 0);
}

function buildApiPayload(
  apiProvider: AnalyticsPreferences['advice']['provider'],
  model: string,
  maxTokens: number,
  provider: Provider,
  mode: 'advice' | 'optimizer',
  metrics: Record<string, number | string>,
  promptSamples: readonly string[],
): Record<string, unknown> {
  const systemPrompt = mode === 'optimizer'
    ? 'You are a usage-efficiency optimizer. Return a JSON object {"recommendations":[{"id","title","category","summary","estimatedImpact","evidenceMetrics"}]} with concise workflow optimizations. Valid categories: cache, model-effort, workflow, context, tool-use.'
    : 'You are a usage analytics advisor. Return a JSON object {"recommendations":[{"id","title","category","summary","estimatedImpact","evidenceMetrics"}]} grounded strictly in the provided numeric metrics. Valid categories: cache, model-effort, workflow, context, tool-use.';
  const userContent = JSON.stringify({
    provider,
    mode,
    metrics,
    ...(promptSamples.length > 0 && { redactedPromptSamples: promptSamples }),
  });

  if (apiProvider === 'anthropic') {
    return {
      model,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: 'user', content: userContent }],
    };
  }
  return {
    model,
    max_tokens: maxTokens,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
  };
}

function parseRecommendations(
  apiProvider: AnalyticsPreferences['advice']['provider'],
  rawText: string,
  now: number,
): AdviceRecommendation[] {
  let contentText = '';
  try {
    const envelope = object(JSON.parse(rawText) as unknown);
    if (apiProvider === 'anthropic' && Array.isArray(envelope?.content)) {
      contentText = envelope.content
        .map(block => object(block))
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => typeof block?.text === 'string' ? block.text : '')
        .join('\n');
    } else if (Array.isArray(envelope?.choices)) {
      const first = object(envelope.choices[0]);
      const message = object(first?.message);
      if (typeof message?.content === 'string') contentText = message.content;
    }
  } catch {
    return [];
  }
  const match = /\{[\s\S]*\}/.exec(contentText);
  if (!match) return [];
  try {
    const parsed = object(JSON.parse(match[0]) as unknown);
    if (!Array.isArray(parsed?.recommendations)) return [];
    const results: AdviceRecommendation[] = [];
    for (const [index, item] of parsed.recommendations.slice(0, 6).entries()) {
      const rec = object(item);
      if (!rec || typeof rec.title !== 'string' || typeof rec.summary !== 'string') continue;
      const category = validCategories.find(c => c === rec.category) ?? 'workflow';
      const evidenceMetrics: Record<string, number | string> = {};
      const rawEvidence = object(rec.evidenceMetrics);
      if (rawEvidence) {
        for (const [key, value] of Object.entries(rawEvidence).slice(0, 8)) {
          if (typeof value === 'number' && Number.isFinite(value)) evidenceMetrics[key] = value;
          else if (typeof value === 'string') evidenceMetrics[key] = value.slice(0, 80);
        }
      }
      results.push({
        id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim().slice(0, 64) : `advice-${now}-${index + 1}`,
        title: rec.title.trim().slice(0, 120),
        category,
        summary: rec.summary.trim().slice(0, 400),
        ...(typeof rec.estimatedImpact === 'string' && rec.estimatedImpact.trim() &&
          { estimatedImpact: rec.estimatedImpact.trim().slice(0, 120) }),
        evidenceMetrics,
      });
    }
    return results;
  } catch {
    return [];
  }
}

async function defaultFetch(url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: Buffer;
  signal: AbortSignal;
}) {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: new Uint8Array(init.body),
    signal: init.signal,
  });
  return { ok: response.ok, status: response.status, text: () => response.text() };
}
