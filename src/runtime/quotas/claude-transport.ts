import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { findExecutable, pathDirectories } from '../executables';
import { providerRequestTimeoutMs, providerResponseLimit } from '../http';
import { UsageResponse } from './provider-usage';

export const claudeUsageUrl = 'https://api.anthropic.com/api/oauth/usage';
export const claudeGrantUsageUrl = `${claudeUsageUrl}?cedar_ember=1`;

export async function curlClaudeUsage(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<UsageResponse> {
  if ((url !== claudeUsageUrl && url !== claudeGrantUsageUrl) || signal?.aborted) return { status: 0 };
  const executable = await findCurl();
  if (!executable || signal?.aborted) return { status: 0 };
  const raw = await new Promise<string | undefined>(resolveOutput => {
    const child = execFile(executable, [
      '--disable', '--silent', '--proto', '=https', '--max-time', '5', '--max-filesize', String(providerResponseLimit),
      '--request', 'GET', '--header', '@-', '--write-out', '\n%{http_code}\n%header{retry-after}', '--url', url,
    ], { cwd: homedir(), encoding: 'utf8', timeout: providerRequestTimeoutMs + 500,
      maxBuffer: providerResponseLimit + 512, windowsHide: true, ...(signal && { signal }) },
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

let cachedCurlKey: string | undefined;
let cachedCurlPath: string | undefined;

async function findCurl(): Promise<string | undefined> {
  const windows = process.platform === 'win32';
  const key = `${process.env.PATH ?? ''}\0${windows ? process.env.SystemRoot ?? '' : ''}`;
  if (cachedCurlKey === key) return cachedCurlPath;
  const name = windows ? 'curl.exe' : 'curl';
  const fallback = windows ? join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/usr/bin';
  const found = await findExecutable([...pathDirectories(), fallback], [name]);
  cachedCurlKey = key;
  cachedCurlPath = found;
  return found;
}
