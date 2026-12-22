import { antigravityOwner } from '../portable-owner';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { Agent, IncomingMessage, request } from 'node:http';
import { join, resolve } from 'node:path';
import { numericField } from '../../shared/validation';
import { object, readBoundedFile, RuntimeError } from '../files';
import { isPidAlive } from '../processes';

const maxHubBytes = 16 * 1024;
const maxHubFiles = 64;
const maxDirectoryEntries = 2048;
const maxResponseBytes = 512 * 1024;
export const antigravityRequestTimeoutMs = 6000;

const loopbackAgent = new Agent({
  keepAlive: true,
  keepAliveMsecs: 1000,
  maxSockets: 4,
  maxFreeSockets: 2,
  timeout: 5_000,
});

export interface AntigravityHub {
  pid: number;
  port: number;
  token: string;
  modifiedAt: number;
}

export interface AntigravityHubAccount {
  portableOwner?: string;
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
    const portableOwner = antigravityOwner(status?.sub);
    return { identity, ...(portableOwner && { portableOwner }), ...(plan && { plan }), quotaEvidence };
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
        host: '127.0.0.1', port: hub.port, method: 'POST', agent: loopbackAgent,
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        signal: AbortSignal.timeout(antigravityRequestTimeoutMs),
        headers: {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
          'Connect-Protocol-Version': '1', 'X-Codeium-Csrf-Token': hub.token,
        },
      }, resolve);
      call.once('socket', socket => {
        socket.ref();
        socket.once('free', () => socket.unref());
      });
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
      if (!response.complete) response.destroy();
    }
  }
}

async function readHubs(root: string): Promise<AntigravityHub[]> {
  try {
    const canonical = await realpath(resolve(root));
    const directory = join(canonical, 'daemon');
    if (!(await lstat(canonical)).isDirectory() || !(await lstat(directory)).isDirectory()) return [];
    const files: { path: string; port: number; modifiedAt: number }[] = [];
    let listed = 0;
    for await (const entry of await opendir(directory)) {
      if (++listed > maxDirectoryEntries) break;
      if (!entry.isFile() || !/^hub_\d{1,5}\.json$/i.test(entry.name)) continue;
      const port = Number(entry.name.slice(4, -5));
      if (port < 1 || port > 65_535) continue;
      const path = join(directory, entry.name);
      const info = await lstat(path).catch(() => undefined);
      if (!info?.isFile()) continue;
      files.push({ path, port, modifiedAt: info.mtimeMs });
    }
    // Sort newest hub files first so accumulated stale hub_<port>.json files on
    // alphabetically ordered filesystems (e.g. NTFS) never crowd out the live hub.
    files.sort((left, right) => right.modifiedAt - left.modifiedAt || right.port - left.port);
    const candidates: AntigravityHub[] = [];
    for (const file of files.slice(0, maxHubFiles)) {
      const hub = await readHub(file.path, file.port).catch(() => undefined);
      if (hub) candidates.push(hub);
    }
    return candidates;
  } catch {
    return [];
  }
}

async function readHub(path: string, port: number): Promise<AntigravityHub | undefined> {
  if (port < 1 || port > 65_535) return;
  const { bytes, info } = await readBoundedFile(path, { maxBytes: maxHubBytes, whole: true,
    validate(info) {
      if (process.getuid && info.uid !== process.getuid()) throw new RuntimeError('The Antigravity hub file belongs to another user.');
    },
  });
  if (!bytes.length) return;
  const record = object(JSON.parse(bytes.toString('utf8')));
  const pid = numericField(record?.pid);
  if (numericField(record?.httpPort) !== port || !pid || !isPidAlive(pid) ||
      typeof record?.csrfToken !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(record.csrfToken)) return;
  return { pid, port, token: record.csrfToken, modifiedAt: info.mtimeMs };
}
