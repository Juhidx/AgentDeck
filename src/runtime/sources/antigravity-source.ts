import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { IncomingMessage, request } from 'node:http';
import { join } from 'node:path';
import { eventIdentifier } from '../../shared/events';
import { AntigravityContextSnapshot, AntigravityConversationContext } from '../../shared/quotas';
import { errorCode, object } from '../files';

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

export class AntigravityHubSource {
  async discover(roots: readonly string[]): Promise<AntigravityHub | undefined> {
    let active: AntigravityHub | undefined;
    for (const root of roots) {
      for (const candidate of await readHubs(root)) {
        if (!active || candidate.modifiedAt > active.modifiedAt ||
            (candidate.modifiedAt === active.modifiedAt && candidate.pid > active.pid)) {
          active = candidate;
        }
      }
    }
    return active;
  }

  async readQuotaSummary(hub: AntigravityHub): Promise<unknown> {
    // The local hub can retain the previous account's summary after switching accounts.
    // The collector throttles this fresh read across processes.
    const body = JSON.stringify({ forceRefresh: true });
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const call = request({
        host: '127.0.0.1', port: hub.port, method: 'POST', agent: false,
        path: '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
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
}

export async function listAntigravityTranscripts(roots: readonly string[], wanted?: ReadonlySet<string>): Promise<TranscriptFile[]> {
  const files = new Map<string, TranscriptFile>();
  for (const root of roots) {
    try {
      const brain = join(await realpath(root), 'brain');
      if (!(await lstat(brain)).isDirectory()) continue;
      const ids = wanted ? [...wanted] : await transcriptDirectories(brain);
      for (let offset = 0; offset < ids.length; offset += 8) {
        const group = await Promise.all(ids.slice(offset, offset + 8).map(id => transcriptFile(brain, id)));
        for (const file of group) {
          if (!file) continue;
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

async function transcriptFile(brain: string, sessionId: string): Promise<TranscriptFile | undefined> {
  if (!eventIdentifier(sessionId) || !/^[a-z\d][a-z\d_.-]*$/i.test(sessionId)) return;
  try {
    const path = join(brain, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
    const resolved = await realpath(path);
    if (path !== resolved) return;
    const info = await lstat(path);
    if (info.isFile() && info.size > 0) return { sessionId, path, modifiedAt: info.mtimeMs };
  } catch {
    // The conversation may lack a transcript or be removed during discovery.
  }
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
    if (data?.type !== 'USER_INPUT' || typeof data.content !== 'string') continue;
    const content = data.content.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '').trim();
    if (content) return content;
  }
}

async function readTranscriptLines(path: string, maximumBytes: number, tail: boolean): Promise<string[]> {
  if ((await realpath(path)) !== path) return [];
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
