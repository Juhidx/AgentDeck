import { FileHandle, lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { eventIdentifier } from '../../shared/events';
import { QuotaWindow, CodexQuotaSnapshot, CodexConversationContext, type ContextModelDetails } from '../../shared/quotas';
import { LiveSession } from '../../shared/sessions';
import { isoTimestamp } from '../../shared/validation';
import { ignoreMissing, ignoreMissingOrTransient, localDirectory, object, openRegularFile, readFileSlice, statStamp } from '../files';
import { codexHome } from '../paths';
import { contextModelDetails } from '../private-text';
import { workspaceLabel } from '../project-label';
import { FileReadCache } from '../read-cache';
import { activityRetentionMs } from '../stored-event';
import { codexSubagentParent } from './codex-rollout-metadata';
import { promptContent, readTranscriptPrompt } from './transcript-prompt';

const maxRollouts = 16;
const maxDiscoveredRollouts = 2000;
const fullRolloutSweepIntervalMs = 30_000;
const unknownActiveSweepCooldownMs = 10_000;
const maxUnknownActiveRetries = 256;
const initialTailBytes = 256 * 1024;
const maxTailBytes = 8 * 1024 * 1024;
const quotaRecordTypes = /"(?:session_meta|turn_context|task_started|turn_started|task_complete|turn_complete|turn_aborted|thread_rolled_back|token_count)"/;

interface RolloutCandidate {
  path: string;
  modifiedAt: number;
  stamp: string;
}

const inFlightRecentRollouts = new Map<string, Promise<RolloutCandidate[]>>();
const quotaRolloutCache = new FileReadCache<CachedRolloutReading>(64);
const recentRolloutDirCache = new Map<string, {
  tracked: RolloutCandidate[];
  lastFullSweepAt: number;
  lastDirectoryStamp: string;
}>();

type QuotaReading = Extract<CodexQuotaSnapshot, { status: 'available' }>;
interface RolloutReading {
  quota?: QuotaReading;
  context?: CodexConversationContext;
}

interface RawRolloutContext {
  sessionId: string;
  observedAt: string;
  usedTokens: number;
  capacityTokens?: number;
  details?: Partial<Record<keyof ContextModelDetails, unknown>>;
}

interface CachedRolloutReading {
  quota?: QuotaReading;
  rawContext?: RawRolloutContext;
  fallbackContext?: RawRolloutContext;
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
const contextConfigs = new FileReadCache<CodexContextConfig | undefined>(4);
const maxConfigBytes = 512 * 1024;

export interface CodexContextConfig {
  readonly modelAutoCompactTokenLimit?: number;
  readonly modelContextWindow?: number;
}

export async function readCodexContextConfig(home = codexHome()): Promise<CodexContextConfig | undefined> {
  const path = join(home, 'config.toml');
  return contextConfigs.read(path, () => readContextConfigFile(path)).catch(() => undefined);
}

async function readContextConfigFile(path: string): Promise<CodexContextConfig | undefined> {
  const { file, info } = await openRegularFile(path);
  try {
    const { bytes } = await readFileSlice(file, info.size, { maxBytes: maxConfigBytes });
    return parseCodexContextConfig(bytes.toString('utf8'));
  } finally {
    await file.close();
  }
}

export function parseCodexContextConfig(toml: string): CodexContextConfig | undefined {
  let section: string | undefined;
  let activeProfile: string | undefined;
  const top: { limit?: number | undefined; window?: number | undefined } = {};
  const profiles = new Map<string, { limit?: number | undefined; window?: number | undefined }>();
  for (const rawLine of toml.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      const match = /^\[\s*([^\]]+?)\s*\](?:\s*#.*)?$/.exec(line);
      section = match?.[1];
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const rawValue = stripTomlComment(line.slice(eq + 1)).trim();
    if (section === undefined) {
      if (key === 'profile') activeProfile = parseTomlString(rawValue);
      else if (key === 'model_auto_compact_token_limit') top.limit = parsePositiveTomlInt(rawValue);
      else if (key === 'model_context_window') top.window = parsePositiveTomlInt(rawValue);
      continue;
    }
    const profileMatch = /^profiles\s*\.\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(section);
    const profileName = profileMatch && (profileMatch[1] ?? profileMatch[2] ?? profileMatch[3]);
    if (!profileName) continue;
    if (key === 'model_auto_compact_token_limit' || key === 'model_context_window') {
      const entry = profiles.get(profileName) ?? {};
      if (key === 'model_auto_compact_token_limit') entry.limit = parsePositiveTomlInt(rawValue);
      else entry.window = parsePositiveTomlInt(rawValue);
      profiles.set(profileName, entry);
    }
  }
  const profile = activeProfile ? profiles.get(activeProfile) : undefined;
  const modelAutoCompactTokenLimit = profile?.limit ?? top.limit;
  const modelContextWindow = profile?.window ?? top.window;
  if (modelAutoCompactTokenLimit === undefined && modelContextWindow === undefined) return undefined;
  return {
    ...(modelAutoCompactTokenLimit !== undefined && { modelAutoCompactTokenLimit }),
    ...(modelContextWindow !== undefined && { modelContextWindow }),
  };
}

function stripTomlComment(value: string): string {
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < value.length; index++) {
    const ch = value[index];
    if (quote) {
      if (quote === '"' && ch === '\\') { index++; continue; }
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return value.slice(0, index);
    }
  }
  return value;
}

function parseTomlString(value: string): string | undefined {
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1);
  }
}

function parsePositiveTomlInt(value: string): number | undefined {
  if (!/^\d[\d_]*$/.test(value)) return undefined;
  const parsed = Number(value.replaceAll('_', ''));
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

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

export async function readThreadIndex(path: string): Promise<Map<string, string>> {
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
  return (await recentCodexRolloutCandidates(sessions, limit)).map(candidate => candidate.path);
}

export async function recentCodexRolloutCandidates(sessions: string, limit = maxRollouts, now = Date.now()): Promise<RolloutCandidate[]> {
  const dirStamp = await newestRolloutDirectoryStamp(sessions).catch(() => 'missing');
  const cached = recentRolloutDirCache.get(sessions);
  const needsFullSweep = !cached ||
    now - cached.lastFullSweepAt >= fullRolloutSweepIntervalMs ||
    dirStamp !== cached.lastDirectoryStamp ||
    cached.tracked.length < limit;

  if (needsFullSweep) {
    const candidates = await recentRolloutFiles(sessions, Math.max(limit, 32));
    if (recentRolloutDirCache.size >= 16) {
      const oldest = recentRolloutDirCache.keys().next().value;
      if (oldest !== undefined) recentRolloutDirCache.delete(oldest);
    }
    recentRolloutDirCache.set(sessions, { tracked: candidates, lastFullSweepAt: now, lastDirectoryStamp: dirStamp });
    return candidates.slice(0, limit);
  }

  const refreshed: RolloutCandidate[] = [];
  for (let index = 0; index < cached.tracked.length; index += 16) {
    const batch = await Promise.all(cached.tracked.slice(index, index + 16).map(async ({ path }) => {
      const info = await lstat(path).catch(ignoreMissingOrTransient);
      if (info?.isFile()) return { path, modifiedAt: info.mtimeMs, stamp: statStamp(info) };
    }));
    for (const item of batch) if (item) refreshed.push(item);
  }
  refreshed.sort((left, right) => right.modifiedAt - left.modifiedAt || left.path.localeCompare(right.path));
  cached.tracked = refreshed;
  return refreshed.slice(0, limit);
}

export function clearCodexRolloutCaches(): void {
  quotaRolloutCache.clear();
  recentRolloutDirCache.clear();
  contextConfigs.clear();
}

async function recentRolloutFiles(sessions: string, limit: number): Promise<RolloutCandidate[]> {
  let pending = inFlightRecentRollouts.get(sessions);
  if (!pending) {
    pending = scanRecentRolloutFiles(sessions).finally(() => {
      if (inFlightRecentRollouts.get(sessions) === pending) inFlightRecentRollouts.delete(sessions);
    });
    inFlightRecentRollouts.set(sessions, pending);
  }
  return (await pending).slice(0, limit);
}

async function scanRecentRolloutFiles(sessions: string): Promise<RolloutCandidate[]> {
  const paths = await listCodexRollouts(sessions);
  const candidates: RolloutCandidate[] = [];
  let next = 0;
  const concurrency = Math.min(32, paths.length);
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < paths.length) {
      const path = paths[next++];
      if (!path) continue;
      const info = await lstat(path).catch(ignoreMissingOrTransient);
      if (info?.isFile()) candidates.push({ path, modifiedAt: info.mtimeMs, stamp: statStamp(info) });
    }
  }));
  return candidates.sort((left, right) => right.modifiedAt - left.modifiedAt || left.path.localeCompare(right.path));
}

async function newestRolloutDirectoryStamp(sessions: string): Promise<string> {
  const rootInfo = await lstat(sessions).catch(ignoreMissing);
  if (!rootInfo?.isDirectory()) return 'missing';
  const [year] = await datedFolders(sessions, /^\d{4}$/);
  if (!year) return statStamp(rootInfo);
  const yearPath = join(sessions, year);
  const [month] = await datedFolders(yearPath, /^\d{2}$/);
  if (!month) return `${statStamp(rootInfo)}|${year}`;
  const monthPath = join(yearPath, month);
  const [day] = await datedFolders(monthPath, /^\d{2}$/);
  if (!day) return `${statStamp(rootInfo)}|${year}/${month}`;
  const dayPath = join(monthPath, day);
  const dayInfo = await lstat(dayPath).catch(ignoreMissing);
  return `${statStamp(rootInfo)}|${year}/${month}/${day}|${dayInfo ? statStamp(dayInfo) : 'missing'}`;
}

export class CodexSubagentReader {
  private readonly subagentRollouts = new FileReadCache<LiveSession | undefined>(64);
  private readonly parentRollouts = new FileReadCache<LiveSession | undefined>(64);
  private trackedPaths: string[] = [];
  private trackedIds = new Set<string>();
  private readonly unknownActiveRetryAt = new Map<string, number>();
  private lastFullSweepAt = -Infinity;
  private lastDirectoryStamp: string | undefined;

  constructor(private readonly sessions?: string, private readonly clock = Date.now) {}

  async read(activeCodexIds?: ReadonlySet<string>): Promise<LiveSession[]> {
    const now = this.clock();
    const cutoff = now - activityRetentionMs;
    const sessionsDir = this.sessions ?? join(codexHome(), 'sessions');
    const paths = (await this.candidateRollouts(sessionsDir, now, activeCodexIds))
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
    const parentCandidates: Array<{ id: string; path: string; stamp: string }> = [];
    const seenParents = new Set<string>();
    for (const { path, stamp } of paths) {
      const id = rolloutSessionId(path);
      if (!id || !parentIds.has(id) || seenParents.has(id)) continue;
      seenParents.add(id);
      parentCandidates.push({ id, path, stamp });
    }
    for (let index = 0; index < parentCandidates.length; index += 8) {
      const batch = await Promise.all(parentCandidates.slice(index, index + 8).map(async ({ id, path, stamp }) => ({
        id,
        parent: await this.parentRollouts.read(path, () => readLiveRollout(path, id), stamp).catch(() => undefined),
      })));
      for (const { id, parent } of batch) {
        if (parent) parents.set(id, parent);
      }
    }
    return [...subagents.values(), ...parents.values()];
  }

  private async candidateRollouts(sessionsDir: string, now: number, activeCodexIds?: ReadonlySet<string>): Promise<RolloutCandidate[]> {
    const dirStamp = await newestRolloutDirectoryStamp(sessionsDir).catch(() => 'missing');
    let hasUnknownActive = false;
    if (activeCodexIds !== undefined) {
      for (const id of activeCodexIds) {
        if (this.trackedIds.has(id)) {
          this.unknownActiveRetryAt.delete(id);
          continue;
        }
        const retryAt = this.unknownActiveRetryAt.get(id);
        if (retryAt === undefined || now >= retryAt) hasUnknownActive = true;
      }
    }
    const needsFullSweep =
      now - this.lastFullSweepAt >= fullRolloutSweepIntervalMs ||
      dirStamp !== this.lastDirectoryStamp ||
      hasUnknownActive;

    if (needsFullSweep) {
      try {
        const candidates = await recentRolloutFiles(sessionsDir, 64);
        this.trackedPaths = candidates.map(candidate => candidate.path);
        this.trackedIds = new Set(candidates.map(candidate => rolloutSessionId(candidate.path)).filter((id): id is string => Boolean(id)));
        this.lastDirectoryStamp = dirStamp;
        this.lastFullSweepAt = now;
        if (activeCodexIds !== undefined) {
          for (const id of activeCodexIds) {
            if (this.trackedIds.has(id)) {
              this.unknownActiveRetryAt.delete(id);
            } else {
              if (this.unknownActiveRetryAt.size >= maxUnknownActiveRetries) {
                const oldest = this.unknownActiveRetryAt.keys().next().value;
                if (oldest !== undefined) this.unknownActiveRetryAt.delete(oldest);
              }
              this.unknownActiveRetryAt.set(id, now + unknownActiveSweepCooldownMs);
            }
          }
        }
        return candidates;
      } catch {
        return [];
      }
    }

    const refreshed: RolloutCandidate[] = [];
    for (let index = 0; index < this.trackedPaths.length; index += 16) {
      const batch = await Promise.all(this.trackedPaths.slice(index, index + 16).map(async path => {
        const info = await lstat(path).catch(ignoreMissingOrTransient);
        if (info?.isFile()) return { path, modifiedAt: info.mtimeMs, stamp: statStamp(info) };
      }));
      for (const item of batch) if (item) refreshed.push(item);
    }
    return refreshed.sort((left, right) => right.modifiedAt - left.modifiedAt || left.path.localeCompare(right.path));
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

export async function readCodexRollout(path: string, config?: CodexContextConfig, stamp?: string): Promise<RolloutReading> {
  const raw = await quotaRolloutCache.read(path, () => readCodexRolloutUncached(path), stamp) ??
    await readCodexRolloutUncached(path);
  return applyCodexContextConfig(raw, config);
}

async function readCodexRolloutUncached(path: string): Promise<CachedRolloutReading> {
  const { file, info: { size } } = await openRegularFile(path);
  try {
    const sessionId = rolloutSessionId(path);
    let result: CachedRolloutReading = {};
    // Most rollouts fit the first read. Expand only when recent tool output has pushed the quota record farther back.
    for (const bytes of [initialTailBytes, 1024 * 1024, maxTailBytes]) {
      const tail = await readTail(file, size, bytes);
      result = readQuotaTail(tail, sessionId);
      if ((result.quota && (!sessionId || result.rawContext)) || size <= bytes) break;
    }
    return result;
  } finally {
    await file.close();
  }
}

function applyCodexContextConfig(reading: CachedRolloutReading, config?: CodexContextConfig): RolloutReading {
  const configuredCapacity = config?.modelAutoCompactTokenLimit ?? config?.modelContextWindow;
  const fallback = configuredCapacity ? reading.fallbackContext : undefined;
  const raw = reading.rawContext && (!fallback || reading.rawContext.observedAt >= fallback.observedAt)
    ? reading.rawContext
    : fallback;
  const capacity = raw ? (config?.modelAutoCompactTokenLimit ?? raw.capacityTokens ?? config?.modelContextWindow) : undefined;
  const context = raw ? codexConversationContext(raw.sessionId, raw.observedAt, raw.usedTokens, capacity, raw.details) : undefined;
  return {
    ...(reading.quota && { quota: reading.quota }),
    ...(context && { context }),
  };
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

function readQuotaTail(tail: string, sessionId: string | undefined): CachedRolloutReading {
  const result: CachedRolloutReading = {};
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
          if (reading?.rawContext && (!result.rawContext || reading.rawContext.observedAt >= result.rawContext.observedAt)) {
            result.rawContext = reading.rawContext;
          }
          if (reading?.fallbackContext && (!result.fallbackContext || reading.fallbackContext.observedAt >= result.fallbackContext.observedAt)) {
            result.fallbackContext = reading.fallbackContext;
          }
          break;
        }
      }
    }
  }
  return result;
}

function parseTokenCount(payload: Record<string, unknown>, timestamp: unknown, sessionId: string | undefined,
  turn: RolloutTurnContext | undefined): CachedRolloutReading | undefined {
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
  const usedTokens = object(info?.last_token_usage)?.total_tokens;
  const rawCapacity = info?.model_context_window;
  const validSessionId = eventIdentifier(sessionId);
  const hasValidUsage = validSessionId && finiteNumber(usedTokens) && Number.isSafeInteger(usedTokens) && usedTokens >= 0;
  let rawContext: RawRolloutContext | undefined;
  let fallbackContext: RawRolloutContext | undefined;
  if (hasValidUsage) {
    if (finiteNumber(rawCapacity) && Number.isSafeInteger(rawCapacity) && rawCapacity > 0) {
      rawContext = { sessionId: validSessionId, observedAt, usedTokens, capacityTokens: rawCapacity, ...(details && { details }) };
    } else if (rawCapacity == null) {
      fallbackContext = { sessionId: validSessionId, observedAt, usedTokens, ...(details && { details }) };
    }
  }
  return {
    ...(windows.length > 0 && { quota: { provider: 'codex', status: 'available', observedAt, windows } }),
    ...(rawContext && { rawContext }),
    ...(fallbackContext && { fallbackContext }),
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
