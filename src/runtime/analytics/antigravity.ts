import { realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import type { AnalyticsUtcHourIndexV1, AntigravityIndexedStep, ProviderAnalyticsSnapshot,
  SessionAnalyticsRow, UtcBucketAggregate } from '../../shared/analytics';
import type { AntigravityQuotaPool } from '../../shared/providers';
import { errorCode } from '../files';
import { agentDeckHome, antigravityTranscriptHomes } from '../paths';
import { redactCredentials } from '../private-text';
import { validProjectLabel } from '../project-label';
import { readStoredSessions } from '../session-store';
import { scanAntigravityTranscriptRoot } from '../sources/antigravity-transcripts';
import { addModelUsage, addPortableProjectUsage, addProjectUsage, emptyUsageBucket } from '../../shared/analytics-buckets';
import { IncrementalLogAnalyticsCollector, type AnalyticsLogRoot, type AnalyticsRefresh, type AnalyticsRootScan } from './collector';
import type { AnalyticsFileCheckpoint } from './index-schema';
import type { AnalyticsIndexStore } from './index-store';
import { priceUsageTokens, PricingCatalog, type PricingResolution, type PricingTokens } from './pricing';
import { PricingOverrides } from './pricing-rates';
import { AccountOwnershipResolver } from './project-identity';
import { AnalyticsStateStore } from './state';
import { AnalyticsWorkerClient } from './worker-client';
import { sameScanCursor, type AnalyticsScanFile, type ScanCursor } from './worker-contract';

type UsageBuckets = Record<string, UtcBucketAggregate>;
interface StepCandidate {
  mtime: number;
  step: AntigravityIndexedStep;
}
interface ConversationStepsEntry {
  portableSession?: string;
  steps: Map<number, StepCandidate>;
}
type SessionSteps = Map<string, ConversationStepsEntry>;

interface PricedStep {
  tokens: number;
  turns: number;
  pricedTokens: number;
  costUsd: number;
  effort?: string;
  pricingTokens: PricingTokens;
}

interface AntigravityAnalyticsOptions {
  homes?: () => readonly string[];
  state?: Pick<AnalyticsStateStore, 'handle' | 'preferences'>;
  store?: AnalyticsIndexStore;
  worker?: Pick<AnalyticsWorkerClient, 'scan'>;
  clock?: () => number;
  readSessions?: () => ReturnType<typeof readStoredSessions>;
  createPricing?: (overrides: string) => Pick<PricingCatalog, 'load' | 'resolve'>;
}

export class AntigravityAnalyticsCollector extends IncrementalLogAnalyticsCollector {
  private readonly state: NonNullable<AntigravityAnalyticsOptions['state']>;
  private readonly worker: NonNullable<AntigravityAnalyticsOptions['worker']>;
  private readonly ownedWorker: AnalyticsWorkerClient | undefined;

  constructor(private readonly options: AntigravityAnalyticsOptions = {}) {
    super('antigravity', options.store);
    this.state = options.state ?? new AnalyticsStateStore();
    if (options.worker) {
      this.worker = options.worker;
    } else {
      this.ownedWorker = new AnalyticsWorkerClient();
      this.worker = this.ownedWorker;
    }
  }

  dispose(): void {
    this.ownedWorker?.dispose();
  }

  protected async roots(signal: AbortSignal): Promise<readonly AnalyticsLogRoot[]> {
    const roots = new Map<string, AnalyticsLogRoot>();
    for (const home of (this.options.homes ?? antigravityTranscriptHomes)()) {
      signal.throwIfAborted();
      try {
        const directory = await realpath(home);
        const homeHash = await this.state.handle('home', directory);
        roots.set(homeHash, { directory, homeHash });
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
    }
    return [...roots.values()];
  }

  protected async scanRoot(root: AnalyticsLogRoot, current: AnalyticsUtcHourIndexV1 | undefined,
    refresh: AnalyticsRefresh): Promise<AnalyticsRootScan> {
    const { signal } = refresh;
    const { files, bounded } = await scanAntigravityTranscriptRoot(root.directory);
    this.requireCompleteManifest(refresh, bounded);
    const checkpoints: AnalyticsUtcHourIndexV1['files'] = bounded ? { ...current?.files } : {};
    const manifest: AnalyticsScanFile[] = [];
    const sessions = new Map<string, { session: string; portableSession: string }>();
    const previous: Record<string, ScanCursor> = {};
    let changed = false;
    for (const file of files) {
      signal.throwIfAborted();
      const relativePath = relative(root.directory, file.path).replaceAll('\\', '/');
      const handle = await this.state.handle('file', `${root.homeHash}\0${relativePath}`);
      const portableSession = AccountOwnershipResolver.entryDigest('antigravity', file.sessionId.toLowerCase());
      sessions.set(handle, {
        session: await this.sessionHandle(file.sessionId),
        portableSession,
      });
      manifest.push({ relativePath, handle });
      const checkpoint = current?.files[handle];
      if (!checkpoint?.antigravity) continue;
      if (!checkpoint.antigravity.portableSession) {
        checkpoints[handle] = { ...checkpoint, antigravity: { ...checkpoint.antigravity, portableSession } };
        changed = true;
      } else {
        checkpoints[handle] = checkpoint;
      }
      const { dev, ino, size, mtimeMs, byteOffset, discardingLine } = checkpoint;
      previous[handle] = { dev, ino, size, mtimeMs, byteOffset, ...(discardingLine && { discardingLine }) };
    }

    changed ||= Object.keys(checkpoints).length !== Object.keys(current?.files ?? {}).length;
    let budgetExhausted = false;
    if (manifest.length) {
      const result = await this.worker.scan({ root: root.directory, files: manifest, previous, antigravity: true },
        signal, progress => refresh.reportProgress(progress));
      budgetExhausted = result.budgetExhausted;
      for (const [handle, scanned] of Object.entries(result.files)) {
        const identity = sessions.get(handle);
        if (!identity || !scanned.antigravity) continue;
        const baseline = scanned.reset ? undefined : checkpoints[handle];
        if (baseline && sameScanCursor(baseline, scanned.cursor)) continue;
        checkpoints[handle] = stepCheckpoint(scanned.cursor, identity.session, identity.portableSession, scanned.antigravity, baseline);
        changed = true;
      }
    }
    const checkpoint: AnalyticsUtcHourIndexV1 | undefined = changed ? { schemaVersion: 1, provider: this.provider, homeHash: root.homeHash,
      updatedAt: new Date((this.options.clock ?? Date.now)()).toISOString(), files: checkpoints } : undefined;
    return { checkpoint, budgetExhausted };
  }

  protected async project(indices: readonly AnalyticsUtcHourIndexV1[]): Promise<ProviderAnalyticsSnapshot> {
    const { customModelPricingJson, projectGrouping } = await this.state.preferences();
    const catalog = this.options.createPricing?.(customModelPricingJson) ??
      new PricingCatalog(new PricingOverrides(customModelPricingJson));
    await catalog.load();
    const projection = new AntigravityUsageProjection(catalog);
    const steps = conversationSteps(indices);
    const labels = steps.size ? await this.projectLabels(steps) : new Map<string, string>();
    const projectHandles = new Map<string, string>();
    const resolveProjectHandle = async (identity: string): Promise<string> => {
      let handle = projectHandles.get(identity);
      if (!handle) {
        handle = await this.state.handle('project', `antigravity\0${identity}`);
        projectHandles.set(identity, handle);
      }
      return handle;
    };
    for (const [session, entry] of steps) {
      const observedLabel = labels.get(session);
      const canonicalLabel = observedLabel ?? 'Unattributed';
      const canonicalIdentity = observedLabel ? `label:${observedLabel}` : 'unknown';
      const displayLabel = observedLabel && projectGrouping === 'flat' ? 'All projects' : canonicalLabel;
      const displayIdentity = observedLabel && projectGrouping === 'flat' ? 'all' : canonicalIdentity;
      const display = { handle: await resolveProjectHandle(displayIdentity), label: displayLabel };
      const canonical = projectGrouping === 'flat'
        ? { handle: await resolveProjectHandle(canonicalIdentity), label: canonicalLabel }
        : undefined;
      projection.addConversation(session, entry.steps.values(), display, entry.portableSession, canonical);
    }
    const updatedAt = indices.map(index => index.updatedAt).sort().at(-1);
    return { provider: this.provider, ...projection.snapshot(), ...(updatedAt && { updatedAt }),
      capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false } };
  }

  private sessionHandle(id: string): Promise<string> {
    return this.state.handle('session', `antigravity\0${id.toLowerCase()}`);
  }

  private async projectLabels(steps: SessionSteps): Promise<Map<string, string>> {
    const { events } = this.options.readSessions ? await this.options.readSessions() : await readStoredSessions(agentDeckHome());
    const latest = new Map<string, { label: string; observedAt: string }>();
    for (const event of events) {
      const label = event.projectLabel;
      if (event.provider !== 'antigravity' || !validProjectLabel(label) || redactCredentials(label) !== label) continue;
      const session = await this.sessionHandle(event.sessionId);
      if (!steps.has(session)) continue;
      const previous = latest.get(session);
      if (!previous || event.occurredAt > previous.observedAt) latest.set(session, { label, observedAt: event.occurredAt });
    }
    return new Map([...latest].map(([session, { label }]) => [session, label]));
  }
}

function stepCheckpoint(cursor: ScanCursor, session: string, portableSession: string, updates: readonly AntigravityIndexedStep[],
  baseline?: AnalyticsFileCheckpoint): AnalyticsFileCheckpoint {
  const steps = new Map(baseline?.antigravity?.steps.map(step => [step.step, step]));
  for (const step of updates) steps.set(step.step, step);
  const hours = new Set([...steps.values()].map(({ observedAt }) => observedAt.slice(0, 13)));
  return { ...cursor, antigravity: { session, portableSession, steps: [...steps.values()] }, buckets: {},
    bucketGranularity: hours.size > 720 ? 'utc-day' : 'utc-hour' };
}

function conversationSteps(indices: readonly AnalyticsUtcHourIndexV1[]): SessionSteps {
  const result: SessionSteps = new Map();
  for (const index of indices) {
    for (const file of Object.values(index.files)) {
      if (!file.antigravity) continue;
      const { session, portableSession, steps } = file.antigravity;
      const conversation = result.get(session) ?? {
        ...(portableSession && { portableSession }),
        steps: new Map<number, StepCandidate>(),
      };
      if (portableSession && !conversation.portableSession) conversation.portableSession = portableSession;
      for (const step of steps) {
        const previous = conversation.steps.get(step.step);
        if (!previous || file.mtimeMs > previous.mtime) conversation.steps.set(step.step, { step, mtime: file.mtimeMs });
      }
      result.set(session, conversation);
    }
  }
  return result;
}

class AntigravityUsageProjection {
  private readonly buckets: UsageBuckets = {};
  private readonly sessions: SessionAnalyticsRow[] = [];
  private readonly poolBuckets: Record<AntigravityQuotaPool, UsageBuckets> = { gemini: {}, 'claude-gpt': {} };

  constructor(private readonly catalog: Pick<PricingCatalog, 'resolve'>) {}

  addConversation(sessionKey: string, entries: Iterable<{ step: AntigravityIndexedStep }>,
    project: { handle: string; label: string }, portableSessionDigest?: string,
    canonicalProject?: { handle: string; label: string }): void {
    const recorded = [...entries].map(({ step }) => step);
    // Checkpoints without usage count as structure only, never as turns or pricing evidence.
    const steps = recorded.filter(({ tokens }) => tokens.some(count => count > 0));
    if (!steps.length) return;
    const hours = new Set(steps.map(({ observedAt }) => observedAt.slice(0, 13)));
    const keyLength = hours.size > 720 ? 10 : 13;
    const owner = steps[0]?.portableOwner;
    const session: SessionAnalyticsRow = {
      ...(owner && steps.every(step => step.portableOwner === owner) && { portableOwner: owner }),
      sessionKey,
      ...(portableSessionDigest && { portableSessionDigest }),
      role: 'unknown',
      ...(recorded.every(step => step.checkpoint !== undefined) && { checkpoints: recorded.filter(step => step.checkpoint).length }),
      startedAt: '',
      lastActiveAt: '',
      usage: emptyUsageBucket(),
    };
    for (const { observedAt, model, effort, tokens: [freshInput, cacheRead, output] } of steps) {
      const timeKey = observedAt.slice(0, keyLength);
      if (!session.startedAt || observedAt < session.startedAt) session.startedAt = observedAt;
      if (observedAt > session.lastActiveAt) session.lastActiveAt = observedAt;
      const pricingTokens = { freshInput, cacheRead, output };
      const price = priceUsageTokens(pricingTokens, this.resolve(model));
      const usage = { ...price, tokens: freshInput + cacheRead + output, turns: 1, pricingTokens, ...(effort && { effort }) };
      const bucket = this.buckets[timeKey] ??= emptyUsageBucket();
      addStep(bucket, usage, model);
      addStep(session.usage, usage, model);
      const byBucket = (session.usageByUtcBucket ??= {});
      const sessionBucket = byBucket[timeKey] ??= emptyUsageBucket();
      addStep(sessionBucket, usage, model);
      const projectUsage = { label: project.label, tokens: usage.tokens, turns: 1, ...price };
      addProjectUsage(bucket, project.handle, projectUsage);
      addProjectUsage(session.usage, project.handle, projectUsage);
      addProjectUsage(sessionBucket, project.handle, projectUsage);
      if (canonicalProject) {
        const canonicalUsage = { label: canonicalProject.label, tokens: usage.tokens, turns: 1, ...price };
        addPortableProjectUsage(bucket, canonicalProject.handle, canonicalUsage);
        addPortableProjectUsage(session.usage, canonicalProject.handle, canonicalUsage);
        addPortableProjectUsage(sessionBucket, canonicalProject.handle, canonicalUsage);
      }
      const pool = modelPool(model);
      if (pool) addStep(this.poolBuckets[pool][timeKey] ??= emptyUsageBucket(), usage, model);
    }
    const first = this.buckets[session.startedAt.slice(0, keyLength)];
    if (first) first.sessions++;
    session.usage.sessions = 1;
    this.sessions.push(session);
  }

  snapshot(): Pick<ProviderAnalyticsSnapshot, 'buckets' | 'sessionRows' | 'apiEquivalentCost' | 'antigravityPoolUsage'> {
    const total = emptyUsageBucket();
    for (const bucket of Object.values(this.buckets)) {
      total.totalTokens += bucket.totalTokens;
      total.pricedTokens += bucket.pricedTokens;
      total.costUsd += bucket.costUsd;
    }
    return {
      buckets: this.buckets, antigravityPoolUsage: this.poolBuckets,
      sessionRows: this.sessions.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt) || a.sessionKey.localeCompare(b.sessionKey)),
      apiEquivalentCost: { usd: total.costUsd, pricedTokens: total.pricedTokens, totalTokens: total.totalTokens,
        pricingCoverage: total.totalTokens ? total.pricedTokens / total.totalTokens : 0 },
    };
  }

  private resolve(model?: string): PricingResolution {
    if (!model) return { source: 'unpriced' };
    return this.catalog.resolve(model, { mode: 'strict' });
  }
}

function addStep(bucket: UtcBucketAggregate, usage: PricedStep, model?: string): void {
  bucket.turns++;
  bucket.inputTokens += usage.pricingTokens.freshInput;
  bucket.cacheReadTokens += usage.pricingTokens.cacheRead;
  bucket.outputTokens += usage.pricingTokens.output;
  bucket.totalTokens += usage.tokens;
  bucket.pricedTokens += usage.pricedTokens;
  bucket.costUsd += usage.costUsd;
  if (model) {
    const { pricedTokens: _pricedTokens, ...modelUsage } = usage;
    addModelUsage(bucket, model, modelUsage);
  }
}

function modelPool(model: string | undefined): AntigravityQuotaPool | undefined {
  // Weekly Value uses the model families confirmed by the provider's quota data.
  const name = model?.split('/').at(-1);
  if (/^gemini-/i.test(name ?? '')) return 'gemini';
  if (/^(?:claude-|gpt-)/i.test(name ?? '')) return 'claude-gpt';
}
