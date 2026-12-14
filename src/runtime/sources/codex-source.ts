import { FileHandle, lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { eventIdentifier } from '../../shared/events';
import { QuotaWindow, CodexQuotaSnapshot, CodexConversationContext, type ContextModelDetails } from '../../shared/quotas';
import { LiveSession } from '../../shared/sessions';
import { isoTimestamp } from '../../shared/validation';
import { localDirectory, object, openRegularFile, readFileSlice, statStamp } from '../files';
import { codexHome } from '../paths';
import { contextModelDetails } from '../private-text';
import { workspaceLabel } from '../project-label';
import { FileReadCache } from '../read-cache';
import { activityRetentionMs } from '../stored-event';
import { codexSubagentParent } from './codex-rollout-metadata';
import { promptContent, readTranscriptPrompt } from './transcript-prompt';

const maxRollouts = 16;
const maxDiscoveredRollouts = 2000;
const initialTailBytes = 256 * 1024;
const maxTailBytes = 8 * 1024 * 1024;
const quotaRecordTypes = /"(?:session_meta|turn_context|task_started|turn_started|task_complete|turn_complete|turn_aborted|thread_rolled_back|token_count)"/;

type QuotaReading = Extract<CodexQuotaSnapshot, { status: 'available' }>;
interface RolloutReading {
  quota?: QuotaReading;
  context?: CodexConversationContext;
}

interface RolloutTurnContext {
  turnId: string | undefined;
  observedAt: string;
  details: Partial<Record<keyof ContextModelDetails, unknown>>;
}

export function rolloutSessionId(path: string): string | undefined {
  return eventIdentifier(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl(?:\.zst)?$/.exec(basename(path))?.[1]);
}

const threadIndexes = new FileReadCache<Map<string, string>>(4);

export async function readCodexThreadNames(ids: ReadonlySet<string>, home = codexHome()): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (!ids.size) return names;
  const path = join(home, 'session_index.jsonl');
  const index = await threadIndexes.read(path, () => readThreadIndex(path)).catch(() => undefined);
  for (const id of ids) {
    const name = index?.get(id);
    if (name !== undefined) names.set(id, name);
  }
  return names;
}

async function readThreadIndex(path: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const { file, info } = await openRegularFile(path);
  try {
    const tail = await readTail(file, info.size, 2 * 1024 * 1024);
    for (const line of tail.split('\n').reverse()) {
      const record = rolloutRecord(line);
      const id = eventIdentifier(record?.id);
      if (id && !names.has(id) && typeof record?.thread_name === 'string') names.set(id, record.thread_name);
    }
    return names;
  } finally {
    await file.close();
  }
}

export async function findCodexTranscripts(ids: ReadonlySet<string>, home = codexHome()): Promise<Map<string, string>> {
  const matches = new Map<string, string>();
  const remaining = new Set(ids);
  for (const path of await listCodexRollouts(join(home, 'sessions'))) {
    const id = rolloutSessionId(path);
    if (id && remaining.delete(id)) matches.set(id, path);
    if (!remaining.size) break;
  }
  return matches;
}

export function readCodexTranscriptPrompt(path: string): Promise<string | undefined> {
  return readTranscriptPrompt(path, record => {
    const payload = object(record?.payload);
    if (record?.type === 'event_msg' && payload?.type === 'user_message' && typeof payload.message === 'string') return payload.message;
    if (record?.type === 'response_item' && payload?.type === 'message' && payload.role === 'user') {
      return promptContent(payload.content, 'input_text');
    }
  });
}

export async function listCodexRollouts(sessionsDirectory: string, fileLimit = maxDiscoveredRollouts, allowZst = false): Promise<string[]> {
  const paths: string[] = [];
  const years = await datedFolders(sessionsDirectory, /^\d{4}$/);
  for (const year of years) {
    const yearPath = join(sessionsDirectory, year);
    const months = await datedFolders(yearPath, /^\d{2}$/);
    const monthDays = await Promise.all(months.map(async month => {
      const monthPath = join(yearPath, month);
      const days = await datedFolders(monthPath, /^\d{2}$/);
      return days.map(day => join(monthPath, day));
    }));
    const dayPaths = monthDays.flat();
    for (let index = 0; index < dayPaths.length; index += 16) {
      const batch = await Promise.all(dayPaths.slice(index, index + 16).map(async dayPath => ({
        dayPath,
        entries: await localDirectory(dayPath),
      })));
      for (const { dayPath, entries } of batch) {
        for (const entry of entries) {
          if (entry.isFile() && rolloutFileName(entry.name, allowZst)) {
            paths.push(join(dayPath, entry.name));
            if (paths.length >= fileLimit) return paths;
          }
        }
      }
    }
  }
  return paths;
}

export async function listArchivedCodexRollouts(directory: string, fileLimit: number): Promise<string[]> {
  const paths: string[] = [];
  for (const entry of await localDirectory(directory)) {
    if (!entry.isFile() || !rolloutFileName(entry.name, true)) continue;
    paths.push(join(directory, entry.name));
    if (paths.length >= fileLimit) return paths;
  }
  return paths.concat(await listCodexRollouts(directory, fileLimit - paths.length, true));
}

function rolloutFileName(name: string, allowZst = false): boolean {
  return allowZst ? /^rollout-.+\.jsonl(?:\.zst)?$/.test(name) : /^rollout-.+\.jsonl$/.test(name);
}

async function datedFolders(path: string, pattern: RegExp): Promise<string[]> {
  return (await localDirectory(path)).filter(entry => entry.isDirectory() && pattern.test(entry.name))
    .map(entry => entry.name).sort().reverse();
}

export async function recentCodexRollouts(sessions: string, limit = maxRollouts): Promise<string[]> {
  return (await recentRolloutFiles(sessions, limit)).map(candidate => candidate.path);
}

async function recentRolloutFiles(sessions: string, limit: number) {
  const paths = await listCodexRollouts(sessions);
  const candidates: Array<{ path: string; modifiedAt: number; stamp: string }> = [];
  let next = 0;
  const concurrency = Math.min(32, paths.length);
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < paths.length) {
      const path = paths[next++];
      if (!path) continue;
      const info = await lstat(path).catch(() => undefined);
      if (info?.isFile()) candidates.push({ path, modifiedAt: info.mtimeMs, stamp: statStamp(info) });
    }
  }));
  return candidates
    .sort((left, right) => right.modifiedAt - left.modifiedAt || left.path.localeCompare(right.path))
    .slice(0, limit);
}

export class CodexSubagentReader {
  private readonly subagentRollouts = new FileReadCache<LiveSession | undefined>(64);
  private readonly parentRollouts = new FileReadCache<LiveSession | undefined>(64);

  constructor(private readonly sessions?: string, private readonly clock = Date.now) {}

  async read(activeCodexIds?: ReadonlySet<string>): Promise<LiveSession[]> {
    const cutoff = this.clock() - activityRetentionMs;
    const paths = (await recentRolloutFiles(this.sessions ?? join(codexHome(), 'sessions'), 64).catch(() => []))
      .filter(file => file.modifiedAt >= cutoff);
    const subagents = new Map<string, LiveSession>();
    for (let index = 0; index < paths.length; index += 8) {
      const batch = await Promise.all(paths.slice(index, index + 8).map(({ path, stamp }) =>
        this.subagentRollouts.read(path, () => readLiveRollout(path), stamp).catch(() => undefined)));
      for (const row of batch) {
        if (!row) continue;
        const previous = subagents.get(row.sessionId);
        if (!previous || row.last.occurredAt > previous.last.occurredAt) subagents.set(row.sessionId, row);
      }
    }
    const parents = new Map<string, LiveSession>();
    const parentIds = new Set([...subagents.values()].flatMap(row =>
      row.parentSessionId && !subagents.has(row.parentSessionId) ? [row.parentSessionId] : []));
    for (const id of activeCodexIds ?? []) {
      if (!subagents.has(id)) parentIds.add(id);
    }
    // A copied parent header inside a fork does not establish a parent card.
    // Read a parent only from its own rollout, within the same bounded scan.
    for (const { path, stamp } of paths) {
      const id = rolloutSessionId(path);
      if (!id || !parentIds.has(id) || parents.has(id)) continue;
      const parent = await this.parentRollouts.read(path, () => readLiveRollout(path, id), stamp).catch(() => undefined);
      if (parent) parents.set(id, parent);
    }
    return [...subagents.values(), ...parents.values()];
  }
}

async function readLiveRollout(path: string, expectedParentId?: string): Promise<LiveSession | undefined> {
  const { file, info } = await openRegularFile(path);
  try {
    const header = await readRolloutHeader(file, info.size);
    if (header?.type !== 'session_meta' || (header.ordinal !== undefined && header.ordinal !== 0)) return;
    const meta = object(header.payload);
    const subagent = object(meta?.source)?.subagent;
    const sessionId = eventIdentifier(meta?.id);
    const parentSessionId = codexSubagentParent(meta);
    const startedAt = isoTimestamp(meta?.timestamp) ?? isoTimestamp(header.timestamp);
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
      const occurredAt = isoTimestamp(entry.timestamp);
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
}

async function readRolloutHeader(file: FileHandle, size: number): Promise<Record<string, unknown> | undefined> {
  for (const limit of [16 * 1024, 512 * 1024]) {
    const { bytes: head } = await readFileSlice(file, size, { maxBytes: limit });
    const firstNewline = head.indexOf(10);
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

export async function readCodexRollout(path: string): Promise<RolloutReading> {
  const { file, info: { size } } = await openRegularFile(path);
  try {
    const sessionId = rolloutSessionId(path);
    let result: RolloutReading = {};
    // Most rollouts fit the first read. Expand only when recent tool output has pushed the quota record farther back.
    for (const bytes of [initialTailBytes, 1024 * 1024, maxTailBytes]) {
      const tail = await readTail(file, size, bytes);
      result = readQuotaTail(tail, sessionId);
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
  const { bytes: tail } = await readFileSlice(file, size, { maxBytes: bytes + 1, offset: position });
  if (start === 0) return tail.toString('utf8');

  // The first record is partial unless the byte preceding the tail was a newline.
  const firstNewline = tail.indexOf(10);
  return firstNewline === -1 ? '' : tail.subarray(firstNewline + 1).toString('utf8');
}

function readQuotaTail(tail: string, sessionId: string | undefined): RolloutReading {
  const result: RolloutReading = {};
  let turn: RolloutTurnContext | undefined;
  for (const line of tail.split('\n')) {
    if (!quotaRecordTypes.test(line)) continue;
    const record = rolloutRecord(line);
    const payload = object(record?.payload);
    if (record?.type === 'turn_context') {
      const observedAt = isoTimestamp(record.timestamp);
      turn = observedAt && payload ? {
        turnId: eventIdentifier(payload.turn_id), observedAt, details: { model: payload.model, reasoningEffort: payload.effort },
      } : undefined;
    } else if (record?.type === 'session_meta') {
      turn = undefined;
    } else if (record?.type === 'event_msg' && payload) {
      switch (payload.type) {
        case 'task_started': case 'turn_started':
          if (!turn?.turnId || turn.turnId !== payload.turn_id) turn = undefined;
          break;
        case 'task_complete': case 'turn_complete': case 'turn_aborted': case 'thread_rolled_back':
          turn = undefined;
          break;
        case 'token_count': {
          const reading = parseTokenCount(payload, record.timestamp, sessionId, turn);
          if (reading?.quota && (!result.quota || reading.quota.observedAt >= result.quota.observedAt)) result.quota = reading.quota;
          if (reading?.context && (!result.context || reading.context.observedAt >= result.context.observedAt)) result.context = reading.context;
          break;
        }
      }
    }
  }
  return result;
}

function parseTokenCount(payload: Record<string, unknown>, timestamp: unknown, sessionId: string | undefined,
  turn: RolloutTurnContext | undefined): RolloutReading | undefined {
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
  const details = turn && turn.observedAt <= observedAt &&
    (payload.turn_id == null || payload.turn_id === turn.turnId) ? turn.details : undefined;
  const context = sessionId ? codexConversationContext(sessionId, observedAt,
    object(info?.last_token_usage)?.total_tokens, info?.model_context_window, details) : undefined;
  return {
    ...(windows.length > 0 && { quota: { provider: 'codex', status: 'available', observedAt, windows } }),
    ...(context && { context }),
  };
}

export function codexConversationContext(id: unknown, observedAt: unknown, usedTokens: unknown, capacityTokens: unknown,
  details?: Partial<Record<keyof ContextModelDetails, unknown>>): CodexConversationContext | undefined {
  const sessionId = eventIdentifier(id);
  if (!sessionId || typeof observedAt !== 'string' || !Number.isFinite(Date.parse(observedAt)) ||
      !finiteNumber(usedTokens) || !Number.isSafeInteger(usedTokens) || usedTokens < 0 || !finiteNumber(capacityTokens) ||
      !Number.isSafeInteger(capacityTokens) || capacityTokens <= 0) return;
  return {
    sessionId, observedAt, usedTokens, capacityTokens, usedPercent: Math.min(100, usedTokens / capacityTokens * 100),
    ...contextModelDetails(details?.model, details?.reasoningEffort),
  };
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
