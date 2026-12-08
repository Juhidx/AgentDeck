import { isDeepStrictEqual } from 'node:util';
import { eventIdentifier } from '../shared/events';
import { ClaudeContextReading, ClaudeQuotaSnapshot, QuotaWindow } from '../shared/quotas';
import { isoFromMillis, isoTimestamp, percentage, timestampMillis } from '../shared/validation';
import { json, object, writeAtomically } from './files';
import { CorruptJsonStateError, readJsonState } from './json-state';
import { LockBusyError, withFileLock } from './locks';
import { agentDeckHome, claudeHome } from './paths';
import { redactCredentials } from './private-text';
import { defaultQuotaAccount, quotaSnapshotPath } from './quota-scope';
import { QuotaObservations } from './quotas/base';

type ClaudeReading = Extract<ClaudeQuotaSnapshot, { status: 'available' }>;
type ClaudeStatuslineReading = Omit<ClaudeReading, 'context'> & { context?: ClaudeContextReading | null; replaceWindows?: true };

export function claudeQuotaPath(home = agentDeckHome(), profile = claudeHome(), accountId = defaultQuotaAccount): string {
  return quotaSnapshotPath(home, 'claude', profile, accountId);
}

export function normalizeClaudeStatusline(payload: unknown, now = Date.now()): ClaudeStatuslineReading | undefined {
  const data = object(payload);
  const limits = object(data?.rate_limits);
  const windows: QuotaWindow[] = [];
  const fiveHour = normalizeLimit(limits?.five_hour, 'primary', 300);
  const weekly = normalizeLimit(limits?.seven_day, 'secondary', 10_080);
  if (fiveHour) windows.push(fiveHour);
  if (weekly) windows.push(weekly);
  const contextWindow = object(data?.context_window);
  const model = object(data?.model);
  const context = contextWindow?.used_percentage === null ? null : parseContext({
    usedPercent: contextWindow?.used_percentage, capacityTokens: contextWindow?.context_window_size, sessionId: data?.session_id,
    usedTokens: currentInputTokens(contextWindow?.current_usage),
    model: contextModel(model?.display_name) ?? contextModel(model?.id), reasoningEffort: object(data?.effort)?.level,
  });
  const replaceWindows = windows.length > 0 || (limits !== undefined && Object.keys(limits).length === 0);
  if (!replaceWindows && context === undefined) return;
  return { provider: 'claude', status: 'available', observedAt: new Date(now).toISOString(), windows,
    ...(context !== undefined && { context }), ...(replaceWindows && { replaceWindows: true }) };
}

function normalizeLimit(input: unknown, kind: QuotaWindow['kind'], durationMinutes: number): QuotaWindow | undefined {
  const value = object(input);
  const usedPercent = value?.used_percentage;
  if (!percentage(usedPercent)) return;
  const reset = value?.resets_at;
  const numericReset = typeof reset === 'string' && /^\d+$/.test(reset) ? Number(reset) : reset;
  const resetsAt = typeof numericReset === 'number' && numericReset > 0
    ? isoFromMillis(numericReset < 1e12 ? numericReset * 1000 : numericReset) : isoTimestamp(numericReset);
  return { kind, usedPercent, durationMinutes, resetsAt: resetsAt ?? null };
}

function capacity(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export async function readClaudeQuotas(home = agentDeckHome(), profile = claudeHome(), accountId = defaultQuotaAccount): Promise<ClaudeQuotaSnapshot> {
  const path = claudeQuotaPath(home, profile, accountId);
  try {
    return await readClaudeQuotaFile(path).catch(error => {
      if (!(error instanceof CorruptJsonStateError)) throw error;
      return withFileLock(`${path}.lock`, () => readClaudeQuotaFile(path, true), { retries: 3 });
    });
  } catch {
    return { provider: 'claude', status: 'unreadable' };
  }
}

async function readClaudeQuotaFile(path: string, recover = false): Promise<ClaudeQuotaSnapshot> {
  return await readJsonState(path, parseQuotaReading, 'The stored Claude quota reading is invalid.', recover) ??
    { provider: 'claude', status: 'no-data' };
}

function parseQuotaReading(value: unknown): ClaudeQuotaSnapshot | undefined {
  const data = object(value);
  if (data?.provider !== 'claude' || data.status !== 'available' || typeof data.observedAt !== 'string' ||
      timestampMillis(data.observedAt) === undefined || !Array.isArray(data.windows)) return;
  const windows = data.windows.flatMap(window => {
    const item = object(window);
    if (item?.kind !== 'primary' && item?.kind !== 'secondary') return [];
    const { usedPercent, resetsAt } = item;
    if (!percentage(usedPercent)) return [];
    const parsed: QuotaWindow = {
      kind: item.kind, usedPercent, durationMinutes: item.kind === 'primary' ? 300 : 10_080,
      resetsAt: typeof resetsAt === 'string' && timestampMillis(resetsAt) !== undefined ? resetsAt : null,
    };
    return [parsed];
  });
  const parsedContext = parseContext(data.context);
  const context = parsedContext && {
    ...parsedContext,
    observedAt: isoTimestamp(object(data.context)?.observedAt) ?? data.observedAt,
  };
  if (windows.length === 0 && !context) return { provider: 'claude', status: 'no-data' };
  return { provider: 'claude', status: 'available', observedAt: data.observedAt, windows, ...(context && { context }) };
}

function parseContext(input: unknown): ClaudeContextReading | undefined {
  const value = object(input);
  const usedPercent = value?.usedPercent;
  if (!percentage(usedPercent)) return;
  const sessionId = eventIdentifier(value?.sessionId);
  const usedTokens = capacity(value?.usedTokens);
  const model = contextModel(value?.model);
  const reasoningEffort = value?.reasoningEffort;
  return {
    usedPercent, capacityTokens: capacity(value?.capacityTokens), ...(sessionId && { sessionId }),
    ...(usedTokens !== null && { usedTokens }), ...(model && { model }),
    ...(typeof reasoningEffort === 'string' && /^(?:low|medium|high|xhigh|max)$/.test(reasoningEffort) && { reasoningEffort }),
  };
}

function currentInputTokens(input: unknown): number | undefined {
  const usage = object(input);
  const components = [usage?.input_tokens, usage?.cache_creation_input_tokens, usage?.cache_read_input_tokens];
  if (!components.every((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) return;
  const total = components.reduce((sum, value) => sum + value, 0);
  if (total > 0 && Number.isSafeInteger(total)) return total;
}

function contextModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const model = value.trim();
  if (/^[\p{L}\p{N}][\p{L}\p{N} ._()+-]{0,79}$/u.test(model) && redactCredentials(model) === model) return model;
}

export async function saveClaudeQuotas(reading: ClaudeStatuslineReading, home = agentDeckHome(), profile = claudeHome(), accountId = defaultQuotaAccount): Promise<boolean> {
  const path = claudeQuotaPath(home, profile, accountId);
  try {
    return await withFileLock(`${path}.lock`, async () => {
      const previous = await readClaudeQuotaFile(path, true);
      if (previous.status === 'available' && previous.observedAt > reading.observedAt) return false;
      const windows = reading.replaceWindows ? reading.windows : previous.status === 'available' ? previous.windows : [];
      const previousContext = previous.status === 'available' ? previous.context : undefined;
      const context = reading.context === null ? undefined : reading.context ?? previousContext;
      if (previous.status === 'no-data' && !windows.length && !context) return false;
      const comparableContext = context && { ...context, observedAt: previousContext?.observedAt };
      if (previous.status === 'available' && isDeepStrictEqual([windows, comparableContext], [previous.windows, previousContext]) &&
          Date.parse(reading.observedAt) - Date.parse(previous.observedAt) < 30_000) return false;
      // Quota-only updates can advance the snapshot clock without touching context.
      const observedContext = reading.context ? { ...reading.context, observedAt: reading.observedAt } : context;
      const snapshot: ClaudeReading = {
        provider: 'claude', status: 'available', observedAt: reading.observedAt, windows,
        ...(observedContext && { context: observedContext }),
      };
      await writeAtomically(path, json(snapshot));
      if (reading.windows.length) {
        const observed = { ...snapshot, windows: reading.windows };
        await new QuotaObservations(home).recordObservation(observed, profile, accountId);
      }
      return true;
    }, { retries: 3 });
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
    return false;
  }
}
