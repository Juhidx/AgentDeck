import { lstat, opendir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { eventIdentifier } from '../../shared/events';
import { AntigravityContextSnapshot, AntigravityConversationContext } from '../../shared/quotas';
import { LiveSession, LiveWorkerOrigin } from '../../shared/sessions';
import { timestampMillis } from '../../shared/validation';
import { errorCode, hash, object, readBoundedFile, statStamp } from '../files';
import { antigravityTranscriptHomes } from '../paths';
import { contextModelDetails } from '../private-text';
import { FileReadCache } from '../read-cache';
import { activityRetentionMs } from '../stored-event';
import { antigravityModel, antigravityTokenCount, antigravityUsageFields } from './antigravity-usage';

const maxTranscriptDirectories = 4096;
const maxTitleBytes = 128 * 1024;
const maxContextBytes = 1024 * 1024;
const maxActivityTranscripts = 64;

interface TranscriptFile {
  sessionId: string;
  path: string;
  modifiedAt: number;
  size: number;
  stamp: string;
}

export interface ListTranscriptOptions {
  cutoff?: number;
  limit?: number;
  clock?: () => number;
}

type NativeWorkerOrigin = Extract<LiveWorkerOrigin, 'subagent' | 'swarm'>;

interface TranscriptActivity {
  row?: LiveSession;
  declaredParent?: string;
  spawned: Map<string, NativeWorkerOrigin>;
  spawnLabels: Map<string, string>;
}

interface BrainSweepState {
  brainStamp: string;
  lastFullSweepAt: number;
  activeIds: string[];
  knownIds: ReadonlySet<string>;
  pendingSince: ReadonlyMap<string, number>;
}

type TranscriptStatResult =
  | { kind: 'file'; file: TranscriptFile }
  | { kind: 'empty'; sessionId: string; modifiedAt: number };

const spawnResultWindowMs = 120_000;
const fullBrainSweepIntervalMs = 30_000;
const recentEmptyBrainWindowMs = 60_000;
const maxTrackedBrainIds = 128;
const maxPendingBrainIds = 32;
const maxCachedBrainDirectories = 32;
const sharedActivityCache = new FileReadCache<TranscriptActivity>(maxActivityTranscripts);
const conversationContextCache = new FileReadCache<AntigravityConversationContext | undefined>(maxActivityTranscripts);
const brainDirectoryCache = new Map<string, { stamp: string; ids: string[]; bounded: boolean }>();
const brainSweepCache = new Map<string, BrainSweepState>();
const inFlightTranscriptLists = new Map<string, Promise<TranscriptFile[]>>();

export class AntigravitySubagentReader {
  constructor(
    private readonly roots = antigravityTranscriptHomes,
    private readonly clock = Date.now,
    private readonly cache: FileReadCache<TranscriptActivity> = sharedActivityCache,
  ) {}

  async read(): Promise<LiveSession[]> {
    const cutoff = this.clock() - activityRetentionMs;
    const files = await listAntigravityTranscripts(this.roots(), undefined, undefined, {
      cutoff,
      limit: maxActivityTranscripts,
      clock: this.clock,
    });
    const children = new Map<string, { row: LiveSession; declaredParent?: string }>();
    const coordinators = new Map<string, LiveSession>();
    const parents = new Map<string, { parentSessionId: string; origin: NativeWorkerOrigin } | undefined>();
    for (let index = 0; index < files.length; index += 8) {
      const batch = await Promise.all(files.slice(index, index + 8).map(async file => ({
        file,
        activity: await this.cache.read(file.path, () => readTranscriptActivity(file), file.stamp).catch(() => undefined),
      })));
      for (const { file, activity } of batch) {
        if (!activity) continue;
        const lowerId = file.sessionId.toLowerCase();
        if (activity.row?.isSubagent) {
          children.set(lowerId, { row: activity.row, ...(activity.declaredParent && { declaredParent: activity.declaredParent }) });
        }
        else if (activity.row) coordinators.set(lowerId, activity.row);
        for (const [child, origin] of activity.spawned) {
          // Competing claims are ambiguous. Keep the subagent visible without a parent.
          const previous = parents.get(child);
          if (!parents.has(child)) parents.set(child, { parentSessionId: file.sessionId, origin });
          else if (previous?.parentSessionId !== file.sessionId) parents.set(child, undefined);
        }
      }
    }
    const visibleParents = new Set<LiveSession>();
    const workers = [...children].map(([id, { row, declaredParent }]) => {
      const claimed = parents.has(id) ? parents.get(id) : undefined;
      const lineage = claimed ?? (!parents.has(id) && declaredParent
        ? { parentSessionId: coordinators.get(declaredParent)?.sessionId ?? declaredParent, origin: 'subagent' as const }
        : undefined);
      if (!lineage) return row;
      const coordinator = coordinators.get(lineage.parentSessionId.toLowerCase());
      if (coordinator) visibleParents.add(coordinator);
      return { ...row, ...lineage };
    });
    return [...workers, ...visibleParents];
  }
}

export async function readAntigravitySubagentLabels(
  ids: ReadonlySet<string>,
  roots: readonly string[] = antigravityTranscriptHomes(),
  clock = Date.now,
): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  if (!ids.size) return labels;
  const wanted = new Map([...ids].map(id => [id.toLowerCase(), id]));
  const cutoff = clock() - activityRetentionMs;
  const files = await listAntigravityTranscripts(roots, undefined, undefined, {
    cutoff,
    limit: maxActivityTranscripts,
    clock,
  });
  for (let index = 0; index < files.length && wanted.size > 0; index += 8) {
    const batch = await Promise.all(files.slice(index, index + 8).map(async file =>
      sharedActivityCache.read(file.path, () => readTranscriptActivity(file), file.stamp).catch(() => undefined),
    ));
    for (const activity of batch) {
      if (!activity?.spawnLabels.size) continue;
      for (const [child, label] of activity.spawnLabels) {
        const originalId = wanted.get(child);
        if (!originalId) continue;
        labels.set(originalId, label);
        wanted.delete(child);
      }
    }
  }
  return labels;
}

export async function listAntigravityTranscripts(
  roots: readonly string[],
  wanted?: ReadonlySet<string>,
  expectedPath?: string,
  options?: ListTranscriptOptions,
): Promise<TranscriptFile[]> {
  if (!wanted && !expectedPath) {
    const cacheKey = `${roots.map(root => resolve(root)).join('\0')}\0transcript.jsonl\0${options?.cutoff ?? ''}\0${options?.limit ?? ''}`;
    const existing = inFlightTranscriptLists.get(cacheKey);
    if (existing) return existing.then(files => files.slice());
    const pending = listAntigravityTranscriptsUncached(roots, undefined, undefined, options)
      .finally(() => { inFlightTranscriptLists.delete(cacheKey); });
    inFlightTranscriptLists.set(cacheKey, pending);
    return pending.then(files => files.slice());
  }
  return listAntigravityTranscriptsUncached(roots, wanted, expectedPath, options);
}

async function listAntigravityTranscriptsUncached(
  roots: readonly string[],
  wanted?: ReadonlySet<string>,
  expectedPath?: string,
  options?: ListTranscriptOptions,
): Promise<TranscriptFile[]> {
  const filename = expectedPath && basename(expectedPath) === 'transcript_full.jsonl'
    ? 'transcript_full.jsonl'
    : 'transcript.jsonl';
  const cutoff = options?.cutoff;
  const limit = options?.limit;
  const now = (options?.clock ?? Date.now)();
  const boundedQuery = !wanted && !expectedPath && (limit !== undefined || cutoff !== undefined);
  const candidates: TranscriptFile[] = [];

  for (const root of roots) {
    try {
      const logicalBrain = join(resolve(root), 'brain');
      const brain = join(await realpath(resolve(root)), 'brain');
      const brainInfo = await lstat(brain);
      if (!brainInfo.isDirectory()) continue;
      const brainStamp = statStamp(brainInfo);
      const cachedSweep = brainSweepCache.get(brain);
      const useActiveSet = Boolean(
        boundedQuery &&
        cachedSweep &&
        cachedSweep.brainStamp === brainStamp &&
        now >= cachedSweep.lastFullSweepAt &&
        now - cachedSweep.lastFullSweepAt < fullBrainSweepIntervalMs,
      );
      const ids = wanted
        ? [...wanted]
        : useActiveSet
          ? cachedSweep!.activeIds
          : (await cachedTranscriptDirectories(brain, brainStamp)).ids;
      const rootCandidates: TranscriptFile[] = [];
      const missingIds: string[] = [];
      const emptyResults = new Map<string, number>();
      const trackSweep = !wanted && !expectedPath && !useActiveSet;
      for (let offset = 0; offset < ids.length; offset += 8) {
        const slice = ids.slice(offset, offset + 8);
        const group = await Promise.all(slice.map(id => transcriptFileStat(brain, id, filename)));
        for (let index = 0; index < slice.length; index += 1) {
          const id = slice[index]!;
          const result = group[index];
          if (!result) {
            if (trackSweep) missingIds.push(id);
            continue;
          }
          if (result.kind === 'empty') {
            if (trackSweep) emptyResults.set(id, result.modifiedAt);
            continue;
          }
          const { file } = result;
          if (expectedPath && relative(expectedPath, file.path) !== '' &&
              relative(expectedPath, join(logicalBrain, relative(brain, file.path))) !== '') continue;
          rootCandidates.push(file);
        }
      }
      if (trackSweep) {
        const trackedCapacity = Math.max((limit ?? 0) * 2, maxTrackedBrainIds);
        const pendingSince = await collectPendingBrainIds(brain, missingIds, emptyResults, cachedSweep, now);
        const activeSet = new Set<string>(
          rootCandidates
            .slice()
            .sort((a, b) => b.modifiedAt - a.modifiedAt)
            .slice(0, trackedCapacity)
            .map(file => file.sessionId),
        );
        for (const id of pendingSince.keys()) activeSet.add(id);
        recordBrainSweep(brain, {
          brainStamp,
          lastFullSweepAt: now,
          activeIds: [...activeSet],
          knownIds: new Set(ids),
          pendingSince,
        });
      }
      for (const file of rootCandidates) {
        if (cutoff !== undefined && file.modifiedAt < cutoff) continue;
        candidates.push(file);
      }
    } catch {
      // One provider root can be absent while the other is in use.
    }
  }

  candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);
  const verified = new Map<string, TranscriptFile>();
  let cursor = 0;
  while (cursor < candidates.length && (limit === undefined || verified.size < limit)) {
    const batchLimit = limit === undefined ? 8 : Math.min(8, limit - verified.size);
    const batch: TranscriptFile[] = [];
    const batchIds = new Set<string>();
    while (cursor < candidates.length && batch.length < batchLimit) {
      const candidate = candidates[cursor]!;
      if (verified.has(candidate.sessionId)) {
        cursor++;
        continue;
      }
      if (batchIds.has(candidate.sessionId)) break;
      batch.push(candidate);
      batchIds.add(candidate.sessionId);
      cursor++;
    }
    if (!batch.length) break;
    const resolved = await Promise.all(batch.map(file => verifyTranscriptFile(file)));
    for (const file of resolved) {
      if (file && !verified.has(file.sessionId)) verified.set(file.sessionId, file);
    }
  }
  return [...verified.values()];
}

export async function scanAntigravityTranscriptRoot(root: string): Promise<{ files: TranscriptFile[]; bounded: boolean }> {
  const brain = join(root, 'brain');
  try {
    const brainInfo = await lstat(brain);
    if (!brainInfo.isDirectory()) return { files: [], bounded: false };
    const { ids, bounded } = await cachedTranscriptDirectories(brain, statStamp(brainInfo));
    const files: TranscriptFile[] = [];
    for (let offset = 0; offset < ids.length; offset += 8) {
      const batch = await Promise.all(ids.slice(offset, offset + 8).map(id => transcriptFile(brain, id, 'transcript.jsonl', true)));
      for (const file of batch) if (file) files.push(file);
    }
    return { files, bounded };
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    return { files: [], bounded: false };
  }
}

async function cachedTranscriptDirectories(brain: string, stamp: string): Promise<{ ids: string[]; bounded: boolean }> {
  const cached = brainDirectoryCache.get(brain);
  if (cached && cached.stamp === stamp) return { ids: cached.ids, bounded: cached.bounded };
  const listed = await transcriptDirectories(brain);
  if (brainDirectoryCache.size >= maxCachedBrainDirectories) {
    const oldest = brainDirectoryCache.keys().next().value;
    if (oldest !== undefined) brainDirectoryCache.delete(oldest);
  }
  brainDirectoryCache.set(brain, { stamp, ids: listed.ids, bounded: listed.bounded });
  return listed;
}

async function transcriptDirectories(brain: string): Promise<{ ids: string[]; bounded: boolean }> {
  const ids: string[] = [];
  let examined = 0;
  for await (const entry of await opendir(brain)) {
    if (entry.isDirectory()) ids.push(entry.name);
    if (++examined >= maxTranscriptDirectories) return { ids, bounded: true };
  }
  return { ids, bounded: false };
}

function recordBrainSweep(brain: string, state: BrainSweepState): void {
  if (brainSweepCache.has(brain)) {
    brainSweepCache.delete(brain);
  } else if (brainSweepCache.size >= maxCachedBrainDirectories) {
    const oldest = brainSweepCache.keys().next().value;
    if (oldest !== undefined) brainSweepCache.delete(oldest);
  }
  brainSweepCache.set(brain, state);
}

function isTranscriptDirectoryId(sessionId: string): boolean {
  return Boolean(eventIdentifier(sessionId) && /^[a-z\d][a-z\d_.-]*$/i.test(sessionId));
}

async function collectPendingBrainIds(
  brain: string,
  missingIds: readonly string[],
  emptyResults: ReadonlyMap<string, number>,
  cachedSweep: BrainSweepState | undefined,
  now: number,
): Promise<Map<string, number>> {
  const pending = new Map<string, number>();
  const isRecent = (timestamp: number) => Math.abs(now - timestamp) <= recentEmptyBrainWindowMs;
  if (cachedSweep) {
    for (const id of missingIds) {
      if (!isTranscriptDirectoryId(id)) continue;
      if (!cachedSweep.knownIds.has(id)) {
        pending.set(id, now);
      } else {
        const since = cachedSweep.pendingSince.get(id);
        if (since !== undefined && now >= since && now - since <= recentEmptyBrainWindowMs) {
          pending.set(id, since);
        }
      }
    }
    for (const [id, emptyMtime] of emptyResults) {
      if (!cachedSweep.knownIds.has(id)) {
        pending.set(id, now);
      } else {
        const since = cachedSweep.pendingSince.get(id);
        if (since !== undefined && now >= since && now - since <= recentEmptyBrainWindowMs) {
          pending.set(id, since);
        } else if (isRecent(emptyMtime)) {
          pending.set(id, emptyMtime);
        }
      }
    }
  } else {
    for (const [id, emptyMtime] of emptyResults) {
      if (isRecent(emptyMtime)) pending.set(id, emptyMtime);
    }
    const validMissing = missingIds.filter(isTranscriptDirectoryId);
    for (let offset = 0; offset < validMissing.length; offset += 8) {
      const checked = await Promise.all(validMissing.slice(offset, offset + 8).map(async id => {
        try {
          const info = await lstat(join(brain, id));
          return info.isDirectory() && isRecent(info.mtimeMs) ? ([id, info.mtimeMs] as const) : undefined;
        } catch {
          return undefined;
        }
      }));
      for (const entry of checked) {
        if (entry) pending.set(entry[0], entry[1]);
      }
    }
  }
  return new Map(
    [...pending.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxPendingBrainIds),
  );
}

async function transcriptFileStat(
  brain: string, sessionId: string, filename: 'transcript.jsonl' | 'transcript_full.jsonl', strict = false,
): Promise<TranscriptStatResult | undefined> {
  if (!isTranscriptDirectoryId(sessionId)) return;
  try {
    const path = join(brain, sessionId, '.system_generated', 'logs', filename);
    const info = await lstat(path);
    if (!info.isFile()) return;
    if (info.size <= 0) return { kind: 'empty', sessionId, modifiedAt: info.mtimeMs };
    return { kind: 'file', file: { sessionId, path, modifiedAt: info.mtimeMs, size: info.size, stamp: statStamp(info) } };
  } catch (error) {
    if (strict && !['ENOENT', 'ENOTDIR', 'ELOOP'].includes(errorCode(error) ?? '')) throw error;
    // The conversation may lack a transcript or be removed during discovery.
  }
}

async function verifyTranscriptFile(candidate: TranscriptFile, strict = false): Promise<TranscriptFile | undefined> {
  try {
    const resolved = await realpath(candidate.path);
    if (relative(candidate.path, resolved) !== '') return;
    return candidate;
  } catch (error) {
    if (strict && !['ENOENT', 'ENOTDIR', 'ELOOP'].includes(errorCode(error) ?? '')) throw error;
  }
}

async function transcriptFile(
  brain: string, sessionId: string, filename: 'transcript.jsonl' | 'transcript_full.jsonl', strict = false,
): Promise<TranscriptFile | undefined> {
  const result = await transcriptFileStat(brain, sessionId, filename, strict);
  return result?.kind === 'file' ? verifyTranscriptFile(result.file, strict) : undefined;
}

async function readTranscriptActivity(file: TranscriptFile): Promise<TranscriptActivity> {
  const entireFile = file.size <= maxContextBytes;
  const head = await readTranscriptLines(file.path, entireFile ? maxContextBytes : maxTitleBytes, false);
  const input = head.filter(line => line.includes('"USER_INPUT"')).map(parseTranscriptLine)
    .find(record => record?.type === 'USER_INPUT');
  const systemInput = input ? undefined : head.filter(line => line.includes('"SYSTEM_MESSAGE"')).map(parseTranscriptLine)
    .find(record => record?.type === 'SYSTEM_MESSAGE');
  const start = recordTime(input ?? systemInput);
  const subagent = isNonUserInput(input) || (!input && systemInput !== undefined);
  const explicitParent = input?.source === 'USER_EXPLICIT';
  const declaredParent = systemInput && typeof systemInput.content === 'string'
    ? systemMessageSender(systemInput.content, file.sessionId)
    : undefined;
  const tail = entireFile ? [] : await readTranscriptLines(file.path, maxContextBytes, true);
  const activity: TranscriptActivity = {
    ...(declaredParent && { declaredParent }),
    spawned: new Map(),
    spawnLabels: new Map(),
  };
  let status: LiveSession['status'] = 'active';
  let lastAt = start;
  let turnStartedAt = start;
  let latestAction = 'PreInvocation';
  for (const segment of [head, tail]) {
    // An unread gap can contain another planner response or spawn result.
    let spawnBatch: { at: number; calls: ({ origin: NativeWorkerOrigin; label?: string } | undefined)[] } | undefined;
    for (const line of segment) {
      if (!/"(?:USER_INPUT|SYSTEM_MESSAGE|PLANNER_RESPONSE|GENERIC)"/.test(line)) continue;
      const record = parseTranscriptLine(line);
      const time = recordTime(record);
      if (time === undefined) continue;
      if (record?.type === 'PLANNER_RESPONSE') {
        const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
        const tracked = calls.map(spawnedWorkerCall);
        spawnBatch = tracked.some(Boolean) ? { at: time, calls: tracked } : undefined;
        if (lastAt === undefined || time >= lastAt) {
          status = calls.length > 0 ? 'active' : 'finished';
          lastAt = time;
          latestAction = status === 'finished' ? 'Stop' : 'PostInvocation';
        }
      } else if (record?.type === 'USER_INPUT' || (subagent && record?.type === 'SYSTEM_MESSAGE')) {
        spawnBatch = undefined;
        if (turnStartedAt === undefined || time > turnStartedAt) turnStartedAt = time;
        if (lastAt === undefined || time >= lastAt) {
          status = 'active';
          lastAt = time;
          latestAction = 'PreInvocation';
        }
      } else if (record?.type === 'GENERIC' && spawnBatch) {
        if (time < spawnBatch.at || time - spawnBatch.at > spawnResultWindowMs) {
          spawnBatch = undefined;
          continue;
        }
        const entry = spawnBatch.calls.shift();
        if (entry && typeof record.content === 'string') {
          const ids = new Set(record.content.toLowerCase().match(/\b[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\b/g));
          ids.delete(file.sessionId.toLowerCase());
          const [child] = ids;
          if (ids.size === 1 && child) {
            activity.spawned.set(child, entry.origin);
            if (entry.label) activity.spawnLabels.set(child, entry.label);
          }
        }
        if (!spawnBatch.calls.length) spawnBatch = undefined;
      }
    }
  }
  if ((subagent || explicitParent) &&
      start !== undefined && lastAt !== undefined && turnStartedAt !== undefined) {
    const finished = status === 'finished';
    activity.row = {
      provider: 'antigravity', source: 'agyfeed', sessionId: file.sessionId, status,
      ...(subagent && { isSubagent: true, origin: 'subagent' }),
      startedAt: new Date(start).toISOString(),
      turnStartedAt: new Date(turnStartedAt).toISOString(),
      last: {
        kind: finished ? 'agent.finished' : 'agent.active',
        sourceEvent: subagent ? (finished ? 'SubagentStop' : 'SubagentStart') : latestAction,
        occurredAt: new Date(lastAt).toISOString(),
      },
    };
  }
  return activity;
}

function spawnedWorkerCall(value: unknown): { origin: NativeWorkerOrigin; label?: string } | undefined {
  const call = object(value);
  const args = object(call?.args);
  if (call?.name === 'invoke_subagent') {
    const label = toolArgString(args?.Role) ?? toolArgString(args?.Prompt);
    return { origin: 'subagent', ...(label && { label }) };
  }
  if (call?.name === 'swarm' && toolArgString(args?.action) === 'add') {
    const label = toolArgString(args?.name) ?? toolArgString(args?.brief);
    return { origin: 'swarm', ...(label && { label }) };
  }
}

function toolArgString(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (!trimmed) return;
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim() || undefined;
    } catch {
      // Fall back to the raw string when quotes are literal text.
    }
  }
  return trimmed;
}

function systemMessageSender(content: string, selfSessionId: string): string | undefined {
  const sender = /\bsender=([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\b/i.exec(content)?.[1]?.toLowerCase();
  if (sender && sender !== selfSessionId.toLowerCase()) return sender;
}

function systemMessagePrompt(content: string): string {
  const body = /\[Message\][^\n]*?\bcontent=([\s\S]*)/i.exec(content)?.[1] ?? content;
  return body.replace(/<\/SYSTEM_MESSAGE>\s*$/i, '').replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '').replace(/\r\n/g, '\n').trim();
}

export async function transcriptRole(path: string): Promise<'root' | 'subagent' | undefined> {
  const head = await readTranscriptLines(path, maxTitleBytes, false);
  const input = head.map(parseTranscriptLine).find(record => record?.type === 'USER_INPUT');
  if (input?.source === 'USER_EXPLICIT') return 'root';
  if (isNonUserInput(input) || (!input && head.some(line => parseTranscriptLine(line)?.type === 'SYSTEM_MESSAGE'))) return 'subagent';
}

function isNonUserInput(record: Record<string, unknown> | undefined): boolean {
  const source = record?.source;
  return typeof source === 'string' && source.length > 0 && source !== 'USER_EXPLICIT';
}

function recordTime(record: Record<string, unknown> | undefined): number | undefined {
  return timestampMillis(record?.created_at);
}

export async function readAntigravityContext(roots: readonly string[]): Promise<AntigravityContextSnapshot | undefined> {
  const files = await listAntigravityTranscripts(roots, undefined, undefined, { limit: 24 });
  const conversations: AntigravityConversationContext[] = [];
  for (const file of files) {
    const context = await conversationContextCache
      .read(file.path, () => readConversationContext(file), file.stamp)
      .catch(() => undefined);
    if (context) conversations.push(context);
    if (conversations.length === 10) break;
  }
  const active = conversations[0];
  if (active) return { active, conversations };
}

async function readConversationContext(file: TranscriptFile): Promise<AntigravityConversationContext | undefined> {
  const lines = await readTranscriptLines(file.path, maxContextBytes, true);
  for (const line of lines.reverse()) {
    if (!line.includes('"PLANNER_RESPONSE"')) continue;
    const data = parseTranscriptLine(line);
    if (data?.type !== 'PLANNER_RESPONSE') continue;
    const { freshInput: fresh, cacheRead: cached } = antigravityUsageFields(data);
    if (fresh === undefined && cached === undefined) continue;
    const usedTokens = (fresh ?? 0) + (cached ?? 0);
    if (!Number.isSafeInteger(usedTokens)) continue;
    const parsedModel = antigravityModel(data);
    const reportedCapacity = data.model_context_window ?? data.context_window_size ?? object(data.context_window)?.max_tokens;
    const capacityTokens = antigravityTokenCount(reportedCapacity) || knownAntigravityContextCapacity(parsedModel?.model) || null;
    const observed = typeof data.created_at === 'string' ? Date.parse(data.created_at) : NaN;
    return {
      sessionId: file.sessionId, observedAt: new Date(Number.isFinite(observed) ? observed : file.modifiedAt).toISOString(),
      usedTokens, capacityTokens, usedPercent: capacityTokens === null ? null : Math.min(100, usedTokens / capacityTokens * 100),
      ...(parsedModel && contextModelDetails(parsedModel.model, parsedModel.effort)),
    };
  }
}

function knownAntigravityContextCapacity(model: string | undefined): number | undefined {
  if (!model) return;
  if (/^gemini-/i.test(model)) return 1_000_000;
  if (/^claude-.*(?:1m|4[-.]6)/i.test(model)) return 1_000_000;
  if (/^claude-/i.test(model)) return 200_000;
  if (/^gpt-oss-/i.test(model)) return 128_000;
  if (/^(?:gpt-5|gpt-6|o[134])/i.test(model)) return 200_000;
}

export async function readAntigravityTranscriptPrompt(path: string, allowSubagent = false): Promise<string | undefined> {
  const findLastUser = (lines: readonly string[], includeNonUser: boolean): string | undefined => {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]!;
      if (!line.includes('"USER_INPUT"')) continue;
      const data = parseTranscriptLine(line);
      if (data?.type !== 'USER_INPUT' || (!includeNonUser && isNonUserInput(data)) || typeof data.content !== 'string') continue;
      const content = transcriptPrompt(data.content);
      if (content) return content;
    }
  };
  const findFirstSystem = (lines: readonly string[]): string | undefined => {
    for (const line of lines) {
      if (!line.includes('"SYSTEM_MESSAGE"')) continue;
      const data = parseTranscriptLine(line);
      if (data?.type !== 'SYSTEM_MESSAGE' || typeof data.content !== 'string') continue;
      const content = systemMessagePrompt(data.content);
      if (content) return content;
    }
  };
  const tailLines = await readTranscriptLines(path, maxContextBytes, true);
  const fromTail = findLastUser(tailLines, false);
  if (fromTail) return fromTail;
  const headLines = await readTranscriptLines(path, maxTitleBytes, false);
  const fromHead = findLastUser(headLines, false);
  if (fromHead) return fromHead;
  if (!allowSubagent) return;
  return findLastUser(tailLines, true) ?? findLastUser(headLines, true) ?? findFirstSystem(headLines);
}

export async function readAntigravityStopIdentity(
  sessionId: string,
  execution: number,
  lastUserInput: string | undefined,
  transcriptPath?: string,
  roots: readonly string[] = antigravityTranscriptHomes(),
): Promise<string | undefined> {
  const prompt = lastUserInput && transcriptPrompt(lastUserInput);
  if (!prompt) return;
  // Use only canonical files discovered inside provider roots. A path from
  // the callback can disambiguate a conversation shared by the app and IDE.
  const expectedPath = transcriptPath && /^~[/\\]/.test(transcriptPath)
    ? join(homedir(), transcriptPath.slice(2))
    : transcriptPath || undefined;
  if (expectedPath && !isAbsolute(expectedPath)) return;
  const [file] = await listAntigravityTranscripts(roots, new Set([sessionId]), expectedPath);
  if (!file) return;
  for (const line of (await readTranscriptLines(file.path, maxContextBytes, true)).reverse()) {
    if (!line.includes('"USER_INPUT"')) continue;
    const record = parseTranscriptLine(line);
    if (record?.type !== 'USER_INPUT') continue;
    if (typeof record.created_at !== 'string' || recordTime(record) === undefined ||
        typeof record.content !== 'string' || transcriptPrompt(record.content) !== prompt) return;
    // The timestamp identifies the recorded input. The execution number can
    // restart with each turn and distinguishes continuations of that input.
    return `antigravity-stop:${hash(`${record.created_at}:${execution}`)}`;
  }
}

function transcriptPrompt(content: string): string {
  const prompt = content.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '').replace(/\r\n/g, '\n').trim();
  // AGY wraps USER_INPUT in transcripts, but sends the bare request in Stop.
  return /^<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>$/i.exec(prompt)?.[1]?.trim() ?? prompt;
}

async function readTranscriptLines(path: string, maximumBytes: number, tail: boolean): Promise<string[]> {
  if (relative(path, await realpath(path)) !== '') return [];
  const { bytes, offset } = await readBoundedFile(path, { maxBytes: maximumBytes, tail });
  const lines = bytes.toString('utf8').split('\n');
  if (offset > 0) lines.shift();
  return lines;
}

function parseTranscriptLine(line: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(line));
  } catch {
    // A provider can be in the middle of appending the last line.
  }
}
