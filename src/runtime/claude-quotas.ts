import { isDeepStrictEqual } from 'node:util';
import { eventIdentifier } from '../shared/events';
import { ClaudeContextReading, ClaudeQuotaSnapshot, QuotaWindow } from '../shared/quotas';
import { isoFromMillis, isoTimestamp, percentage, timestampMillis } from '../shared/validation';
import { json, object, writeAtomically } from './files';
import { CorruptJsonStateError, readJsonState } from './json-state';
import { LockBusyError, withFileLock } from './locks';
import { agentDeckHome, claudeHome } from './paths';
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
  const context = contextWindow?.used_percentage === null ? null : parseContext({
    usedPercent: contextWindow?.used_percentage, capacityTokens: contextWindow?.context_window_size, sessionId: data?.session_id,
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
  const context = parseContext(data.context);
  if (windows.length === 0 && !context) return { provider: 'claude', status: 'no-data' };
  return { provider: 'claude', status: 'available', observedAt: data.observedAt, windows, ...(context && { context }) };
}

function parseContext(input: unknown): ClaudeContextReading | undefined {
  const value = object(input);
  const usedPercent = value?.usedPercent;
  const sessionId = eventIdentifier(value?.sessionId);
  if (percentage(usedPercent)) return { usedPercent, capacityTokens: capacity(value?.capacityTokens), ...(sessionId && { sessionId }) };
}

export async function saveClaudeQuotas(reading: ClaudeStatuslineReading, home = agentDeckHome(), profile = claudeHome(), accountId = defaultQuotaAccount): Promise<boolean> {
  const path = claudeQuotaPath(home, profile, accountId);
  try {
    return await withFileLock(`${path}.lock`, async () => {
      const previous = await readClaudeQuotaFile(path, true);
      if (previous.status === 'available' && previous.observedAt > reading.observedAt) return false;
      const windows = reading.replaceWindows ? reading.windows : previous.status === 'available' ? previous.windows : [];
      const context = reading.context === null ? undefined : (reading.context ?? (previous.status === 'available' ? previous.context : undefined));
      if (previous.status === 'no-data' && !windows.length && !context) return false;
      if (previous.status === 'available' && isDeepStrictEqual([windows, context], [previous.windows, previous.context]) &&
          Date.parse(reading.observedAt) - Date.parse(previous.observedAt) < 30_000) return false;
      const snapshot: ClaudeReading = {
        provider: 'claude', status: 'available', observedAt: reading.observedAt, windows, ...(context && { context }),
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
