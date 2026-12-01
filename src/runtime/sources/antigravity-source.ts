import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { IncomingMessage, request } from 'node:http';
import { join } from 'node:path';
import { errorCode, object } from '../files';

const maxHubBytes = 16 * 1024;
const maxHubFiles = 64;
const maxDirectoryEntries = 512;
const maxResponseBytes = 512 * 1024;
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
