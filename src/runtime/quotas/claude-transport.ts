import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { object } from '../files';
import { UsageResponse, readProviderJson, usageRequestTimeoutMs, usageResponseLimit, usageTimestamp, validBearer } from './provider-usage';

export const claudeUsageUrl = 'https://api.anthropic.com/api/oauth/usage';
export const claudeGrantUsageUrl = `${claudeUsageUrl}?cedar_ember=1`;

export function useClaudeKeychain(profile: string, platform = process.platform, home = homedir()): boolean {
  return platform === 'darwin' && resolve(profile).toLowerCase() === resolve(home, '.claude').toLowerCase();
}

export async function readClaudeCredentials(profile: string, {
  platform = process.platform, home = homedir(), readKeychain = readDefaultKeychain, clock = Date.now,
} = {}): Promise<unknown> {
  if (useClaudeKeychain(profile, platform, home)) {
    const stored = await readKeychain();
    const oauth = object(object(stored)?.claudeAiOauth);
    const expiry = usageTimestamp(oauth?.expiresAt);
    if (validBearer(oauth?.accessToken) && (!expiry || Date.parse(expiry) > clock() + 60_000)) return stored;
  }
  return readProviderJson(join(profile, '.credentials.json'));
}

async function readDefaultKeychain(): Promise<unknown> {
  const raw = await new Promise<string | undefined>(resolveOutput => {
    execFile('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], {
      cwd: homedir(), encoding: 'utf8', timeout: 3000, maxBuffer: usageResponseLimit,
    }, (error, stdout) => resolveOutput(error ? undefined : stdout));
  });
  try {
    if (raw) return JSON.parse(raw);
  } catch {
    // An unsupported Keychain entry leaves the local status line available.
  }
}

export async function curlClaudeUsage(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<UsageResponse> {
  if ((url !== claudeUsageUrl && url !== claudeGrantUsageUrl) || signal?.aborted) return { status: 0 };
  const executable = await findCurl();
  if (!executable || signal?.aborted) return { status: 0 };
  const raw = await new Promise<string | undefined>(resolveOutput => {
    const child = execFile(executable, [
      '--disable', '--silent', '--proto', '=https', '--max-time', '5', '--max-filesize', String(usageResponseLimit),
      '--request', 'GET', '--header', '@-', '--write-out', '\n%{http_code}\n%header{retry-after}', '--url', url,
    ], { cwd: homedir(), encoding: 'utf8', timeout: usageRequestTimeoutMs + 500,
      maxBuffer: usageResponseLimit + 512, windowsHide: true, ...(signal && { signal }) },
    (error, stdout) => resolveOutput(error ? undefined : stdout));
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(Object.entries(headers).map(([name, value]) => `${name}: ${value}\n`).join(''));
  });
  return parseCurlUsage(raw);
}

export function parseCurlUsage(raw: string | undefined): UsageResponse {
  if (!raw) return { status: 0 };
  const code = /\n([1-5]\d\d)(?:\r?\n([^\r\n]{0,256}))?$/.exec(raw);
  if (!code) return { status: 0 };
  const status = Number(code[1]);
  const retryAfter = status === 429 ? code[2]?.trim() : undefined;
  const result = { status, ...(retryAfter && { retryAfter }) };
  try {
    return { ...result, data: JSON.parse(raw.slice(0, code.index)) };
  } catch {
    return result;
  }
}

async function findCurl(): Promise<string | undefined> {
  const windows = process.platform === 'win32';
  const name = windows ? 'curl.exe' : 'curl';
  const fallback = windows ? join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/usr/bin';
  const directories = (process.env.PATH ?? '').split(delimiter).map(path => path.replace(/^"(.*)"$/, '$1'));
  for (const directory of new Set([...directories, fallback].filter(isAbsolute))) {
    const path = join(directory, name);
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch {
      // Check the next installed candidate.
    }
  }
}
