import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ClaudeContextReading, ClaudeQuotaSnapshot, QuotaWindow } from '../shared/quotas';
import { errorCode, hash, json, object, writeAtomically } from './files';
import { LockBusyError, withFileLock } from './locks';
import { agentDeckHome, claudeHome } from './paths';

type ClaudeReading = Extract<ClaudeQuotaSnapshot, { status: 'available' }>;
type ClaudeStatuslineReading = Omit<ClaudeReading, 'context'> & { context?: ClaudeContextReading | null };

export function claudeQuotaPath(home = agentDeckHome(), profile = claudeHome()): string {
  return join(home, 'quotas', `claude-${hash(profile)}.json`);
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
  const used = percentage(contextWindow?.used_percentage);
  const context = used !== undefined ? { usedPercent: used, capacityTokens: capacity(contextWindow?.context_window_size) }
    : contextWindow?.used_percentage === null ? null : undefined;
  if (!windows.length && context === undefined) return;
  return { provider: 'claude', status: 'available', observedAt: new Date(now).toISOString(), windows, ...(context !== undefined && { context }) };
}

function normalizeLimit(input: unknown, kind: QuotaWindow['kind'], durationMinutes: number): QuotaWindow | undefined {
  const value = object(input);
  const usedPercent = percentage(value?.used_percentage);
  if (usedPercent === undefined) return;
  const reset = value?.resets_at;
  const date = new Date(typeof reset === 'number' && reset > 0 ? reset * 1000 : NaN);
  return { kind, usedPercent, durationMinutes, resetsAt: Number.isFinite(date.getTime()) ? date.toISOString() : null };
}

function percentage(value: unknown): number | undefined {
  if (typeof value === 'number' && value >= 0 && value <= 100) return value;
}

function capacity(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export async function readClaudeQuotas(home = agentDeckHome(), profile = claudeHome()): Promise<ClaudeQuotaSnapshot> {
  try {
    const data = object(JSON.parse(await readFile(claudeQuotaPath(home, profile), 'utf8')));
    if (data?.provider === 'claude' && data.status === 'available' && typeof data.observedAt === 'string' &&
        Number.isFinite(Date.parse(data.observedAt)) && Array.isArray(data.windows)) {
      const windows = data.windows.flatMap(window => {
        const item = object(window);
        if (item?.kind !== 'primary' && item?.kind !== 'secondary') return [];
        const usedPercent = percentage(item.usedPercent);
        if (usedPercent === undefined) return [];
        const parsed: QuotaWindow = {
          kind: item.kind, usedPercent, durationMinutes: item.kind === 'primary' ? 300 : 10_080,
          resetsAt: typeof item.resetsAt === 'string' && Number.isFinite(Date.parse(item.resetsAt)) ? item.resetsAt : null,
        };
        return [parsed];
      });
      const context = parseContext(data.context);
      if (windows.length > 0 || context) return {
        provider: 'claude', status: 'available', observedAt: data.observedAt, windows, ...(context && { context }),
      };
      return { provider: 'claude', status: 'no-data' };
    }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { provider: 'claude', status: 'no-data' };
  }
  return { provider: 'claude', status: 'unreadable' };
}

function parseContext(input: unknown): ClaudeContextReading | undefined {
  const value = object(input);
  const usedPercent = percentage(value?.usedPercent);
  if (usedPercent !== undefined) return { usedPercent, capacityTokens: capacity(value?.capacityTokens) };
}

export async function saveClaudeQuotas(reading: ClaudeStatuslineReading, home = agentDeckHome(), profile = claudeHome()): Promise<boolean> {
  const path = claudeQuotaPath(home, profile);
  try {
    return await withFileLock(`${path}.lock`, async () => {
      const previous = await readClaudeQuotas(home, profile);
      if (previous.status === 'available' && previous.observedAt > reading.observedAt) return false;
      const latestWindows = new Map((previous.status === 'available' ? previous.windows : []).map(window => [window.kind, window]));
      for (const window of reading.windows) latestWindows.set(window.kind, window);
      const windows = [...latestWindows.values()].sort((left, right) => left.kind.localeCompare(right.kind));
      const context = reading.context === null ? undefined : (reading.context ?? (previous.status === 'available' ? previous.context : undefined));
      if (previous.status === 'no-data' && !windows.length && !context) return false;
      if (previous.status === 'available' && json([windows, context]) === json([previous.windows, previous.context]) &&
          Date.parse(reading.observedAt) - Date.parse(previous.observedAt) < 30_000) return false;
      const snapshot: ClaudeReading = {
        provider: 'claude', status: 'available', observedAt: reading.observedAt, windows, ...(context && { context }),
      };
      await writeAtomically(path, json(snapshot));
      return true;
    });
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
    return false;
  }
}
