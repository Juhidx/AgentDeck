import { FileHandle, lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { eventIdentifier } from '../shared/events';
import { QuotaWindow, CodexQuotaSnapshot, CodexConversationContext } from '../shared/quotas';
import { codexHome } from './paths';
import { listCodexRollouts, rolloutSessionId } from './rollouts';

const maxRollouts = 16;
const maxDayFolders = 7;
const initialTailBytes = 256 * 1024;
const maxTailBytes = 8 * 1024 * 1024;

type QuotaReading = Extract<CodexQuotaSnapshot, { status: 'available' }>;
interface RolloutReading {
  quota?: QuotaReading;
  context?: CodexConversationContext;
}

export async function readCodexQuotas(home = codexHome()): Promise<CodexQuotaSnapshot> {
  let newest: QuotaReading | undefined;
  const contexts: CodexConversationContext[] = [];
  let unreadable = false;

  try {
    for (const path of await recentRollouts(join(home, 'sessions'))) {
      try {
        const { quota, context } = await readRollout(path);
        if (quota && (!newest || quota.observedAt >= newest.observedAt)) newest = quota;
        if (context) contexts.push(context);
      } catch (error) {
        unreadable ||= !isMissing(error);
      }
    }
  } catch {
    unreadable = true;
  }

  const ranked = contexts.sort((left, right) => right.observedAt.localeCompare(left.observedAt));
  const active = ranked[0];
  if (!active) return newest ?? { provider: 'codex', status: unreadable ? 'unreadable' : 'no-data' };
  const seen = new Set<string>();
  const conversations = ranked.filter(context => {
    if (seen.has(context.sessionId)) return false;
    seen.add(context.sessionId);
    return true;
  }).slice(0, 10);
  return { ...(newest ?? { provider: 'codex', status: 'available', observedAt: active.observedAt, windows: [] }), context: { active, conversations } };
}

async function recentRollouts(sessions: string): Promise<string[]> {
  const paths = await listCodexRollouts(sessions, maxDayFolders);
  const candidates: Array<{ path: string; modifiedAt: number }> = [];
  for (let index = 0; index < paths.length; index += 32) {
    const batch = await Promise.all(paths.slice(index, index + 32).map(async path => {
      const info = await lstat(path).catch(() => undefined);
      if (info?.isFile()) return { path, modifiedAt: info.mtimeMs };
    }));
    candidates.push(...batch.filter(candidate => candidate !== undefined));
  }
  return candidates.sort((left, right) => right.modifiedAt - left.modifiedAt)
    .slice(0, maxRollouts).map(candidate => candidate.path);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function readRollout(path: string): Promise<RolloutReading> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const sessionId = rolloutSessionId(path);
    const result: RolloutReading = {};
    // Most rollouts fit the first read. Expand only when recent tool output has pushed the quota record farther back.
    for (const bytes of [initialTailBytes, 1024 * 1024, maxTailBytes]) {
      const tail = await readTail(file, size, bytes);
      for (const line of tail.split('\n')) {
        const reading = parseTokenCount(line, sessionId);
        if (reading?.quota && (!result.quota || reading.quota.observedAt >= result.quota.observedAt)) result.quota = reading.quota;
        if (reading?.context && (!result.context || reading.context.observedAt >= result.context.observedAt)) result.context = reading.context;
      }
      if ((result.quota && (!sessionId || result.context)) || size <= bytes) break;
    }
    return result;
  } finally {
    await file.close();
  }
}

async function readTail(file: FileHandle, size: number, bytes: number): Promise<string> {
  const start = Math.max(0, size - bytes);
  const position = start > 0 ? start - 1 : 0;
  const buffer = Buffer.alloc(size - position);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await file.read(buffer, length, buffer.length - length, position + length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  const tail = buffer.subarray(0, length);
  if (start === 0) return tail.toString('utf8');

  // The first record is partial unless the byte preceding the tail was a newline.
  const firstNewline = tail.indexOf(10);
  return firstNewline === -1 ? '' : tail.subarray(firstNewline + 1).toString('utf8');
}

function parseTokenCount(line: string, sessionId: string | undefined): RolloutReading | undefined {
  if (!line.includes('"token_count"')) return;

  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    // The active Codex process may still be writing its last line.
    return;
  }

  const message = record(entry);
  const payload = record(message?.payload);
  if (message?.type !== 'event_msg' || payload?.type !== 'token_count') return;

  const timestamp = message.timestamp;
  const time = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
  if (!Number.isFinite(time)) return;

  const limits = record(payload.rate_limits);
  const windows: QuotaWindow[] = [];
  for (const kind of ['primary', 'secondary'] as const) {
    const window = parseWindow(kind, limits?.[kind], time);
    if (window) windows.push(window);
  }

  const observedAt = new Date(time).toISOString();
  const info = record(payload.info);
  const context = sessionId ? codexConversationContext(sessionId, observedAt,
    record(info?.last_token_usage)?.total_tokens, info?.model_context_window) : undefined;
  return {
    ...(windows.length > 0 && { quota: { provider: 'codex', status: 'available', observedAt, windows } }),
    ...(context && { context }),
  };
}

export function codexConversationContext(id: unknown, observedAt: unknown, usedTokens: unknown, capacityTokens: unknown): CodexConversationContext | undefined {
  const sessionId = eventIdentifier(id);
  if (!sessionId || typeof observedAt !== 'string' || !Number.isFinite(Date.parse(observedAt)) ||
      !finiteNumber(usedTokens) || !Number.isSafeInteger(usedTokens) || usedTokens < 0 || !finiteNumber(capacityTokens) ||
      !Number.isSafeInteger(capacityTokens) || capacityTokens <= 0) return;
  return { sessionId, observedAt, usedTokens, capacityTokens, usedPercent: Math.min(100, usedTokens / capacityTokens * 100) };
}

function parseWindow(kind: QuotaWindow['kind'], value: unknown, time: number): QuotaWindow | undefined {
  const window = record(value);
  if (!finiteNumber(window?.used_percent)) return;

  const reset = window.resets_at;
  const relativeReset = window.resets_in_seconds;
  let resetTime = NaN;
  if (finiteNumber(reset) && reset > 0) {
    resetTime = reset < 1e12 ? reset * 1000 : reset;
  } else if (finiteNumber(relativeReset) && relativeReset >= 0) {
    resetTime = time + relativeReset * 1000;
  }

  const resetDate = new Date(resetTime);
  const duration = window.window_minutes;
  return {
    kind,
    usedPercent: Math.max(0, Math.min(100, window.used_percent)),
    durationMinutes: finiteNumber(duration) && duration > 0 ? duration : null,
    resetsAt: Number.isNaN(resetDate.getTime()) ? null : resetDate.toISOString(),
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
