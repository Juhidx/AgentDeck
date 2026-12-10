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

type NativeWorkerOrigin = Extract<LiveWorkerOrigin, 'subagent' | 'swarm'>;

interface TranscriptActivity {
  row?: LiveSession;
  spawned: Map<string, NativeWorkerOrigin>;
}

const spawnResultWindowMs = 120_000;

export class AntigravitySubagentReader {
  private readonly cache = new FileReadCache<TranscriptActivity>(maxActivityTranscripts);

  constructor(private readonly roots = antigravityTranscriptHomes, private readonly clock = Date.now) {}

  async read(): Promise<LiveSession[]> {
    const cutoff = this.clock() - activityRetentionMs;
    const files = (await listAntigravityTranscripts(this.roots()))
      .filter(file => file.modifiedAt >= cutoff).slice(0, maxActivityTranscripts);
    const children = new Map<string, LiveSession>();
    const coordinators = new Map<string, LiveSession>();
    const parents = new Map<string, { parentSessionId: string; origin: NativeWorkerOrigin } | undefined>();
    for (let index = 0; index < files.length; index += 8) {
      const batch = await Promise.all(files.slice(index, index + 8).map(async file => ({
        file,
        activity: await this.cache.read(file.path, () => readTranscriptActivity(file), file.stamp).catch(() => undefined),
      })));
      for (const { file, activity } of batch) {
        if (!activity) continue;
        if (activity.row?.isSubagent) children.set(file.sessionId.toLowerCase(), activity.row);
        else if (activity.row && activity.spawned.size) coordinators.set(file.sessionId, activity.row);
        for (const [child, origin] of activity.spawned) {
          // Competing claims are ambiguous. Keep the subagent visible without a parent.
          const previous = parents.get(child);
          if (!parents.has(child)) parents.set(child, { parentSessionId: file.sessionId, origin });
          else if (previous?.parentSessionId !== file.sessionId) parents.set(child, undefined);
        }
      }
    }
    const visibleParents = new Set<LiveSession>();
    const workers = [...children].map(([id, row]) => {
      const lineage = parents.get(id);
      if (!lineage) return row;
      const coordinator = coordinators.get(lineage.parentSessionId);
      if (coordinator) visibleParents.add(coordinator);
      return { ...row, ...lineage };
    });
    return [...workers, ...visibleParents];
  }
}

export async function listAntigravityTranscripts(
  roots: readonly string[], wanted?: ReadonlySet<string>, expectedPath?: string,
): Promise<TranscriptFile[]> {
  const files = new Map<string, TranscriptFile>();
  const filename = expectedPath && basename(expectedPath) === 'transcript_full.jsonl'
    ? 'transcript_full.jsonl'
    : 'transcript.jsonl';
  for (const root of roots) {
    try {
      const logicalBrain = join(resolve(root), 'brain');
      const brain = join(await realpath(resolve(root)), 'brain');
      if (!(await lstat(brain)).isDirectory()) continue;
      const ids = wanted ? [...wanted] : (await transcriptDirectories(brain)).ids;
      for (let offset = 0; offset < ids.length; offset += 8) {
        const group = await Promise.all(ids.slice(offset, offset + 8).map(id => transcriptFile(brain, id, filename)));
        for (const file of group) {
          if (!file) continue;
          if (expectedPath && relative(expectedPath, file.path) !== '' &&
              relative(expectedPath, join(logicalBrain, relative(brain, file.path))) !== '') continue;
          const previous = files.get(file.sessionId);
          if (!previous || file.modifiedAt > previous.modifiedAt) files.set(file.sessionId, file);
        }
      }
    } catch {
      // One provider root can be absent while the other is in use.
    }
  }
  return [...files.values()].sort((a, b) => b.modifiedAt - a.modifiedAt);
}

export async function scanAntigravityTranscriptRoot(root: string): Promise<{ files: TranscriptFile[]; bounded: boolean }> {
  const brain = join(root, 'brain');
  try {
    if (!(await lstat(brain)).isDirectory()) return { files: [], bounded: false };
    const { ids, bounded } = await transcriptDirectories(brain);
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

async function transcriptDirectories(brain: string): Promise<{ ids: string[]; bounded: boolean }> {
  const ids: string[] = [];
  let examined = 0;
  for await (const entry of await opendir(brain)) {
    if (entry.isDirectory()) ids.push(entry.name);
    if (++examined >= maxTranscriptDirectories) return { ids, bounded: true };
  }
  return { ids, bounded: false };
}

async function transcriptFile(
  brain: string, sessionId: string, filename: 'transcript.jsonl' | 'transcript_full.jsonl', strict = false,
): Promise<TranscriptFile | undefined> {
  if (!eventIdentifier(sessionId) || !/^[a-z\d][a-z\d_.-]*$/i.test(sessionId)) return;
  try {
    const path = join(brain, sessionId, '.system_generated', 'logs', filename);
    const resolved = await realpath(path);
    if (relative(path, resolved) !== '') return;
    const info = await lstat(path);
    if (info.isFile() && info.size > 0) {
      return { sessionId, path, modifiedAt: info.mtimeMs, size: info.size, stamp: statStamp(info) };
    }
  } catch (error) {
    if (strict && !['ENOENT', 'ENOTDIR', 'ELOOP'].includes(errorCode(error) ?? '')) throw error;
    // The conversation may lack a transcript or be removed during discovery.
  }
}

async function readTranscriptActivity(file: TranscriptFile): Promise<TranscriptActivity> {
  const entireFile = file.size <= maxContextBytes;
  const head = await readTranscriptLines(file.path, entireFile ? maxContextBytes : maxTitleBytes, false);
  const input = head.filter(line => line.includes('"USER_INPUT"')).map(parseTranscriptLine)
    .find(record => record?.type === 'USER_INPUT');
  const start = recordTime(input);
  const subagent = isNonUserInput(input);
  const explicitParent = input?.source === 'USER_EXPLICIT';
  const tail = entireFile ? [] : await readTranscriptLines(file.path, maxContextBytes, true);
  const activity: TranscriptActivity = { spawned: new Map() };
  let status: LiveSession['status'] = 'active';
  let lastAt = start;
  let turnStartedAt = start;
  let latestAction = 'PreInvocation';
  for (const segment of [head, tail]) {
    // An unread gap can contain another planner response or spawn result.
    let spawn: { at: number; origin: NativeWorkerOrigin } | undefined;
    for (const line of segment) {
      if (!/"(?:USER_INPUT|PLANNER_RESPONSE|GENERIC)"/.test(line)) continue;
      const record = parseTranscriptLine(line);
      const time = recordTime(record);
      if (time === undefined) continue;
      if (record?.type === 'PLANNER_RESPONSE') {
        const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
        const origin = calls.length === 1 ? spawnedWorkerOrigin(calls[0]) : undefined;
        spawn = origin ? { at: time, origin } : undefined;
        if (lastAt === undefined || time >= lastAt) {
          status = calls.length > 0 ? 'active' : 'finished';
          lastAt = time;
          latestAction = status === 'finished' ? 'Stop' : 'PostInvocation';
        }
      } else if (record?.type === 'USER_INPUT') {
        spawn = undefined;
        if (turnStartedAt === undefined || time > turnStartedAt) turnStartedAt = time;
        if (lastAt === undefined || time >= lastAt) {
          status = 'active';
          lastAt = time;
          latestAction = 'PreInvocation';
        }
      } else if (record?.type === 'GENERIC' && spawn) {
        if (time >= spawn.at && time - spawn.at <= spawnResultWindowMs && typeof record.content === 'string') {
          const ids = new Set(record.content.toLowerCase().match(/\b[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\b/g));
          ids.delete(file.sessionId.toLowerCase());
          const [child] = ids;
          if (ids.size === 1 && child) activity.spawned.set(child, spawn.origin);
        }
        // Only the first result after a spawn can establish the link.
        spawn = undefined;
      }
    }
  }
  if ((subagent || (explicitParent && activity.spawned.size)) &&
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

function spawnedWorkerOrigin(value: unknown): NativeWorkerOrigin | undefined {
  const call = object(value);
  if (call?.name === 'invoke_subagent') return 'subagent';
  if (call?.name === 'swarm' && object(call.args)?.action === 'add') return 'swarm';
}

function isNonUserInput(record: Record<string, unknown> | undefined): boolean {
  const source = record?.source;
  return typeof source === 'string' && source.length > 0 && source !== 'USER_EXPLICIT';
}

function recordTime(record: Record<string, unknown> | undefined): number | undefined {
  return timestampMillis(record?.created_at);
}

export async function readAntigravityContext(roots: readonly string[]): Promise<AntigravityContextSnapshot | undefined> {
  const files = await listAntigravityTranscripts(roots);
  const conversations: AntigravityConversationContext[] = [];
  for (const file of files.slice(0, 24)) {
    const context = await readConversationContext(file).catch(() => undefined);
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

export async function readAntigravityTranscriptPrompt(path: string): Promise<string | undefined> {
  const findLast = (lines: readonly string[]): string | undefined => {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]!;
      if (!line.includes('"USER_INPUT"')) continue;
      const data = parseTranscriptLine(line);
      if (data?.type !== 'USER_INPUT' || isNonUserInput(data) || typeof data.content !== 'string') continue;
      const content = transcriptPrompt(data.content);
      if (content) return content;
    }
  };
  const fromTail = findLast(await readTranscriptLines(path, maxContextBytes, true));
  if (fromTail) return fromTail;
  return findLast(await readTranscriptLines(path, maxTitleBytes, false));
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
