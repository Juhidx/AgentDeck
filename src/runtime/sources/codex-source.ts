import { constants } from 'node:fs';
import { FileHandle, lstat, open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { eventIdentifier } from '../../shared/events';
import { QuotaWindow, CodexQuotaSnapshot, CodexConversationContext } from '../../shared/quotas';
import { LiveSession } from '../../shared/sessions';
import { localDirectory, object } from '../files';
import { codexHome } from '../paths';
import { workspaceLabel } from '../project-label';
import { activityRetentionMs } from '../stored-event';

const maxRollouts = 16;
const maxDayFolders = 7;
const initialTailBytes = 256 * 1024;
const maxTailBytes = 8 * 1024 * 1024;

type QuotaReading = Extract<CodexQuotaSnapshot, { status: 'available' }>;
interface RolloutReading {
  quota?: QuotaReading;
  context?: CodexConversationContext;
}

export function rolloutSessionId(path: string): string | undefined {
  return eventIdentifier(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/.exec(basename(path))?.[1]);
}

export async function readCodexThreadNames(ids: ReadonlySet<string>, home = codexHome()): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (!ids.size) return names;
  const path = join(home, 'session_index.jsonl');
  try {
    const before = await lstat(path);
    if (!before.isFile()) return names;
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) return names;
      const tail = await readTail(file, info.size, 2 * 1024 * 1024);
      for (const line of tail.split('\n').reverse()) {
        const record = rolloutRecord(line);
        const id = eventIdentifier(record?.id);
        if (!id || !ids.has(id) || names.has(id) || typeof record?.thread_name !== 'string') continue;
        names.set(id, record.thread_name);
        if (names.size === ids.size) break;
      }
    } finally {
      await file.close();
    }
  } catch {
    // The index is optional and can rotate while Codex is running.
  }
  return names;
}

export async function listCodexRollouts(sessionsDirectory: string, dayLimit: number): Promise<string[]> {
  const paths: string[] = [];
  let days = 0;
  for (const year of await datedFolders(sessionsDirectory, /^\d{4}$/)) {
    const yearPath = join(sessionsDirectory, year);
    for (const month of await datedFolders(yearPath, /^\d{2}$/)) {
      const monthPath = join(yearPath, month);
      for (const day of await datedFolders(monthPath, /^\d{2}$/)) {
        const dayPath = join(monthPath, day);
        const previousCount = paths.length;
        for (const entry of await localDirectory(dayPath)) {
          if (entry.isFile() && /^rollout-.+\.jsonl$/.test(entry.name)) paths.push(join(dayPath, entry.name));
        }
        if (paths.length > previousCount && ++days === dayLimit) return paths;
      }
    }
  }
  return paths;
}

async function datedFolders(path: string, pattern: RegExp): Promise<string[]> {
  return (await localDirectory(path)).filter(entry => entry.isDirectory() && pattern.test(entry.name))
    .map(entry => entry.name).sort().reverse();
}

export async function recentCodexRollouts(sessions: string, limit = maxRollouts): Promise<string[]> {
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
    .slice(0, limit).map(candidate => candidate.path);
}

export class CodexSubagentReader {
  constructor(private readonly sessions = join(codexHome(), 'sessions'), private readonly clock = Date.now) {}

  async read(): Promise<LiveSession[]> {
    const paths = await recentCodexRollouts(this.sessions, 64).catch(() => []);
    const cutoff = this.clock() - activityRetentionMs;
    const subagents = new Map<string, LiveSession>();
    for (let index = 0; index < paths.length; index += 8) {
      const batch = await Promise.all(paths.slice(index, index + 8).map(path => readLiveRollout(path, cutoff)));
      for (const row of batch) {
        if (!row) continue;
        const previous = subagents.get(row.sessionId);
        if (!previous || row.last.occurredAt > previous.last.occurredAt) subagents.set(row.sessionId, row);
      }
    }
    const parents = new Map<string, LiveSession>();
    const parentIds = new Set([...subagents.values()].flatMap(row =>
      row.parentSessionId && !subagents.has(row.parentSessionId) ? [row.parentSessionId] : []));
    // A copied parent header inside a fork does not establish a parent card.
    // Read a parent only from its own rollout, within the same bounded scan.
    for (const path of paths) {
      const id = rolloutSessionId(path);
      if (!id || !parentIds.has(id) || parents.has(id)) continue;
      const parent = await readLiveRollout(path, cutoff, id);
      if (parent) parents.set(id, parent);
    }
    return [...subagents.values(), ...parents.values()];
  }
}

async function readLiveRollout(path: string, cutoff: number, expectedParentId?: string): Promise<LiveSession | undefined> {
  try {
    const before = await lstat(path);
    if (!before.isFile() || before.mtimeMs < cutoff) return;
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) return;
      const header = await readRolloutHeader(file, info.size);
      if (header?.type !== 'session_meta' || (header.ordinal !== undefined && header.ordinal !== 0)) return;
      const meta = object(header.payload);
      const subagent = object(meta?.source)?.subagent;
      const spawn = object(object(subagent)?.thread_spawn);
      const sessionId = eventIdentifier(meta?.id);
      const parentSessionId = eventIdentifier(spawn?.parent_thread_id) ??
        (meta?.thread_source === 'subagent' ? eventIdentifier(meta.parent_thread_id) : undefined);
      const startedAt = timestamp(meta?.timestamp) ?? timestamp(header.timestamp);
      if (!sessionId || !startedAt) return;
      if (expectedParentId) {
        if (sessionId !== expectedParentId || subagent !== undefined || meta?.thread_source === 'subagent') return;
      } else if (!parentSessionId || sessionId === parentSessionId) {
        return;
      }
      const stopEvent = parentSessionId ? 'SubagentStop' : 'Stop';
      const row: LiveSession = {
        provider: 'codex', source: 'rollout', sessionId,
        ...(parentSessionId && { parentSessionId, origin: 'subagent' as const }),
        startedAt, turnStartedAt: startedAt, status: 'active',
        last: { kind: 'session.started', sourceEvent: parentSessionId ? 'SubagentStart' : 'SessionStart', occurredAt: startedAt },
      };
      const projectLabel = workspaceLabel(meta?.cwd);
      if (projectLabel) row.projectLabel = projectLabel;
      // The first meta record belongs to the child. Copied records from the
      // parent are present in older inline forks and must not drive child state.
      const tail = await readTail(file, info.size, initialTailBytes);
      for (const line of tail.split('\n')) {
        if (!line.includes('"event_msg"')) continue;
        const entry = rolloutRecord(line);
        if (entry?.type !== 'event_msg') continue;
        const occurredAt = timestamp(entry.timestamp);
        if (!occurredAt || occurredAt < row.last.occurredAt) continue;
        const event = object(entry.payload);
        switch (event?.type) {
          case 'task_started': case 'turn_started':
            row.status = 'active';
            row.turnStartedAt = occurredAt;
            row.last = { kind: 'agent.active', sourceEvent: 'TurnStarted', occurredAt };
            break;
          case 'task_complete': case 'turn_complete':
            row.status = object(event.error) ? 'failed' : 'finished';
            row.last = { kind: row.status === 'failed' ? 'agent.failed' : 'agent.finished', sourceEvent: stopEvent, occurredAt };
            break;
          case 'turn_aborted':
            row.status = 'interrupted';
            row.last = { kind: 'agent.interrupted', sourceEvent: stopEvent, occurredAt };
            break;
          case 'turn_failed':
            row.status = 'failed';
            row.last = { kind: 'agent.failed', sourceEvent: stopEvent, occurredAt };
            break;
        }
      }
      return row;
    } finally {
      await file.close();
    }
  } catch {
    // The rollout may be rotated or still be written by Codex.
  }
}

async function readRolloutHeader(file: FileHandle, size: number): Promise<Record<string, unknown> | undefined> {
  for (const limit of [16 * 1024, 512 * 1024]) {
    const head = Buffer.alloc(Math.min(size, limit));
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    const firstNewline = head.subarray(0, bytesRead).indexOf(10);
    if (firstNewline >= 0) return rolloutRecord(head.subarray(0, firstNewline).toString('utf8'));
    if (size <= limit) return;
  }
}

function rolloutRecord(text: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(text));
  } catch {
    // A partially written JSONL record is retried on the next scan.
  }
}

function timestamp(value: unknown): string | undefined {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
}

export async function readCodexRollout(path: string): Promise<RolloutReading> {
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

  const message = object(entry);
  const payload = object(message?.payload);
  if (message?.type !== 'event_msg' || payload?.type !== 'token_count') return;

  const timestamp = message.timestamp;
  const time = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
  if (!Number.isFinite(time)) return;

  const limits = object(payload.rate_limits);
  const windows: QuotaWindow[] = [];
  for (const kind of ['primary', 'secondary'] as const) {
    const window = parseWindow(kind, limits?.[kind], time);
    if (window) windows.push(window);
  }

  const observedAt = new Date(time).toISOString();
  const info = object(payload.info);
  const context = sessionId ? codexConversationContext(sessionId, observedAt,
    object(info?.last_token_usage)?.total_tokens, info?.model_context_window) : undefined;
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
  const window = object(value);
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

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
