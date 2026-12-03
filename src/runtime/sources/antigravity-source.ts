import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { IncomingMessage, request } from 'node:http';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { eventIdentifier } from '../../shared/events';
import { AntigravityContextSnapshot, AntigravityConversationContext } from '../../shared/quotas';
import { LiveSession, LiveWorkerOrigin } from '../../shared/sessions';
import { errorCode, hash, object } from '../files';
import { antigravityTranscriptHomes } from '../paths';
import { activityRetentionMs } from '../stored-event';

const maxHubBytes = 16 * 1024;
const maxHubFiles = 64;
const maxDirectoryEntries = 512;
const maxResponseBytes = 512 * 1024;
const maxTranscriptDirectories = 4096;
const maxTitleBytes = 128 * 1024;
const maxContextBytes = 1024 * 1024;
export const antigravityRequestTimeoutMs = 6000;

export interface AntigravityHub {
  pid: number;
  port: number;
  token: string;
  modifiedAt: number;
}

export interface AntigravityHubAccount {
  identity: string;
  plan?: string;
  quotaEvidence: { model: string; remaining: number; resetsAt: string }[];
}

export function antigravityIdentity(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length <= 320 && /^[^\s\p{C}@]+@[^\s\p{C}@]+$/u.test(value)) {
    return value.toLowerCase();
  }
}

export class AntigravityHubSource {
  async discover(roots: readonly string[]): Promise<AntigravityHub | undefined> {
    return (await this.discoverAll(roots))[0];
  }

  async discoverAll(roots: readonly string[]): Promise<AntigravityHub[]> {
    const hubs = (await Promise.all(roots.map(readHubs))).flat()
      .sort((left, right) => right.modifiedAt - left.modifiedAt || right.pid - left.pid);
    const ports = new Set<number>();
    return hubs.filter(hub => {
      if (ports.has(hub.port)) return false;
      ports.add(hub.port);
      return true;
    });
  }

  async readAccount(hub: AntigravityHub): Promise<AntigravityHubAccount | undefined> {
    const payload = object(await this.readHub(hub, 'GetUserStatus', {
      metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' },
    }));
    const status = object(payload?.userStatus);
    const identity = antigravityIdentity(status?.email);
    if (!identity) return;
    const models = object(status?.cascadeModelConfigData)?.clientModelConfigs;
    const rawPlan = object(object(status?.planStatus)?.planInfo)?.planName ?? object(status?.userTier)?.name;
    const plan = typeof rawPlan === 'string' ? rawPlan.replace(/^(?:Google AI |Gemini )/i, '').trim() : undefined;
    const quotaEvidence = Array.isArray(models) ? models.flatMap(entry => {
      const model = object(entry);
      const quota = object(model?.quotaInfo);
      if (typeof model?.label !== 'string' || typeof quota?.remainingFraction !== 'number' ||
          !Number.isFinite(quota.remainingFraction) || quota.remainingFraction < 0 || quota.remainingFraction > 1 ||
          typeof quota.resetTime !== 'string') return [];
      return [{ model: model.label, remaining: quota.remainingFraction, resetsAt: quota.resetTime }];
    }) : [];
    return { identity, ...(plan && { plan }), quotaEvidence };
  }

  async readQuotaSummary(hub: AntigravityHub): Promise<unknown> {
    // The local hub can retain the previous account's summary after switching accounts.
    // The collector throttles this fresh read across processes.
    return this.readHub(hub, 'RetrieveUserQuotaSummary', { forceRefresh: true });
  }

  private async readHub(hub: AntigravityHub, method: 'GetUserStatus' | 'RetrieveUserQuotaSummary',
    payload: Record<string, unknown>): Promise<unknown> {
    const body = JSON.stringify(payload);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const call = request({
        host: '127.0.0.1', port: hub.port, method: 'POST', agent: false,
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        signal: AbortSignal.timeout(antigravityRequestTimeoutMs),
        headers: {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
          'Connect-Protocol-Version': '1', 'X-Codeium-Csrf-Token': hub.token,
        },
      }, resolve);
      call.once('error', reject);
      call.end(body);
    });
    try {
      if (response.statusCode !== 200) return;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > maxResponseBytes) return;
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } finally {
      response.destroy();
    }
  }
}

interface TranscriptFile {
  sessionId: string;
  path: string;
  modifiedAt: number;
  size: number;
}

type NativeWorkerOrigin = Extract<LiveWorkerOrigin, 'subagent' | 'swarm'>;

interface TranscriptActivity {
  row?: LiveSession;
  spawned: Map<string, NativeWorkerOrigin>;
}

type CachedTranscriptActivity = Pick<TranscriptFile, 'modifiedAt' | 'size'> & { activity: TranscriptActivity };
const spawnResultWindowMs = 120_000;

export class AntigravitySubagentReader {
  private cache = new Map<string, CachedTranscriptActivity>();

  constructor(private readonly roots = antigravityTranscriptHomes, private readonly clock = Date.now) {}

  async read(): Promise<LiveSession[]> {
    const cutoff = this.clock() - activityRetentionMs;
    const files = (await listAntigravityTranscripts(this.roots())).filter(file => file.modifiedAt >= cutoff).slice(0, 64);
    const nextCache = new Map<string, CachedTranscriptActivity>();
    const children = new Map<string, LiveSession>();
    const coordinators = new Map<string, LiveSession>();
    const parents = new Map<string, { parentSessionId: string; origin: NativeWorkerOrigin } | undefined>();
    for (let index = 0; index < files.length; index += 8) {
      const batch = await Promise.all(files.slice(index, index + 8).map(async file => {
        const cached = this.cache.get(file.path);
        const activity = cached?.modifiedAt === file.modifiedAt && cached.size === file.size
          ? cached.activity : await readTranscriptActivity(file).catch(() => undefined);
        return { file, activity };
      }));
      for (const { file, activity } of batch) {
        if (!activity) continue;
        nextCache.set(file.path, { modifiedAt: file.modifiedAt, size: file.size, activity });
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
    this.cache = nextCache;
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
      const ids = wanted ? [...wanted] : await transcriptDirectories(brain);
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

async function transcriptDirectories(brain: string): Promise<string[]> {
  const ids: string[] = [];
  let examined = 0;
  for await (const entry of await opendir(brain)) {
    if (entry.isDirectory()) ids.push(entry.name);
    if (++examined >= maxTranscriptDirectories) break;
  }
  return ids;
}

async function transcriptFile(
  brain: string, sessionId: string, filename: 'transcript.jsonl' | 'transcript_full.jsonl',
): Promise<TranscriptFile | undefined> {
  if (!eventIdentifier(sessionId) || !/^[a-z\d][a-z\d_.-]*$/i.test(sessionId)) return;
  try {
    const path = join(brain, sessionId, '.system_generated', 'logs', filename);
    const resolved = await realpath(path);
    if (relative(path, resolved) !== '') return;
    const info = await lstat(path);
    if (info.isFile() && info.size > 0) return { sessionId, path, modifiedAt: info.mtimeMs, size: info.size };
  } catch {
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
  const time = typeof record?.created_at === 'string' ? Date.parse(record.created_at) : NaN;
  if (Number.isFinite(time)) return time;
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
    const detail = object(data.usage);
    const fresh = tokenCount(data.input_tokens ?? detail?.input_tokens);
    const cached = tokenCount(data.cache_read_tokens ?? detail?.cache_read_tokens);
    if (fresh === undefined && cached === undefined) continue;
    const usedTokens = (fresh ?? 0) + (cached ?? 0);
    if (!Number.isSafeInteger(usedTokens)) continue;
    const reportedCapacity = data.model_context_window ?? data.context_window_size ?? object(data.context_window)?.max_tokens;
    const capacityTokens = tokenCount(reportedCapacity) || null;
    const observed = typeof data.created_at === 'string' ? Date.parse(data.created_at) : NaN;
    return {
      sessionId: file.sessionId, observedAt: new Date(Number.isFinite(observed) ? observed : file.modifiedAt).toISOString(),
      usedTokens, capacityTokens, usedPercent: capacityTokens === null ? null : Math.min(100, usedTokens / capacityTokens * 100),
    };
  }
}

function tokenCount(value: unknown): number | undefined {
  const count = numericField(value);
  if (count !== undefined && Number.isSafeInteger(count) && count >= 0) return count;
}

export async function readAntigravityTranscriptPrompt(path: string): Promise<string | undefined> {
  for (const line of await readTranscriptLines(path, maxTitleBytes, false)) {
    if (!line.includes('"USER_INPUT"')) continue;
    const data = parseTranscriptLine(line);
    if (data?.type !== 'USER_INPUT') continue;
    if (isNonUserInput(data)) return;
    if (typeof data.content !== 'string') continue;
    const content = transcriptPrompt(data.content);
    if (content) return content;
  }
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
    if (recordTime(record) === undefined || typeof record.content !== 'string' || transcriptPrompt(record.content) !== prompt) return;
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
  if (relative(path, await realpath(path)) !== '' || !(await lstat(path)).isFile()) return [];
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile()) return [];
    const bytes = Math.min(info.size, maximumBytes);
    const offset = tail ? info.size - bytes : 0;
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await file.read(buffer, 0, bytes, offset);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    if (offset > 0) lines.shift();
    return lines;
  } finally {
    await file.close();
  }
}

function parseTranscriptLine(line: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(line));
  } catch {
    // A provider can be in the middle of appending the last line.
  }
}

async function readHubs(root: string): Promise<AntigravityHub[]> {
  try {
    const directory = join(root, 'daemon');
    if (!(await lstat(root)).isDirectory() || !(await lstat(directory)).isDirectory()) return [];
    const candidates: AntigravityHub[] = [];
    let listed = 0;
    let examined = 0;
    for await (const entry of await opendir(directory)) {
      if (++listed > maxDirectoryEntries) break;
      if (!entry.isFile() || !/^hub_\d{1,5}\.json$/i.test(entry.name)) continue;
      const port = Number(entry.name.slice(4, -5));
      const hub = await readHub(join(directory, entry.name), port).catch(() => undefined);
      if (hub) candidates.push(hub);
      if (++examined >= maxHubFiles) break;
    }
    return candidates;
  } catch {
    return [];
  }
}

async function readHub(path: string, port: number): Promise<AntigravityHub | undefined> {
  if (port < 1 || port > 65_535 || !(await lstat(path)).isFile()) return;
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size === 0 || info.size > maxHubBytes || (process.getuid && info.uid !== process.getuid())) return;
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(buffer);
    const record = object(JSON.parse(buffer.toString('utf8', 0, bytesRead)));
    const pid = numericField(record?.pid);
    if (numericField(record?.httpPort) !== port || !pid || !pidIsAlive(pid) ||
        typeof record?.csrfToken !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(record.csrfToken)) return;
    return { pid, port, token: record.csrfToken, modifiedAt: info.mtimeMs };
  } finally {
    await file.close();
  }
}

function numericField(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\d{1,10}$/.test(value)) return Number(value);
}

function pidIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}
