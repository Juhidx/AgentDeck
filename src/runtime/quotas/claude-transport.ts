import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { UsageResponse, readProviderJson, usageRequestTimeoutMs, usageResponseLimit } from './provider-usage';

export const claudeUsageUrl = 'https://api.anthropic.com/api/oauth/usage';
export const claudeGrantUsageUrl = `${claudeUsageUrl}?cedar_ember=1`;

export function useClaudeKeychain(profile: string, platform = process.platform, home = homedir()): boolean {
  return platform === 'darwin' && resolve(profile) === join(home, '.claude');
}

export async function readClaudeCredentials(profile: string): Promise<unknown> {
  const file = await readProviderJson(join(profile, '.credentials.json'));
  if (file !== undefined || !useClaudeKeychain(profile)) return file;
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

export async function curlClaudeUsage(url: string, headers: Record<string, string>): Promise<UsageResponse> {
  if (url !== claudeUsageUrl && url !== claudeGrantUsageUrl) return { status: 0 };
  const executable = process.platform === 'win32' ?
    join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe') : '/usr/bin/curl';
  const raw = await new Promise<string | undefined>(resolveOutput => {
    const child = execFile(executable, [
      '--disable', '--silent', '--proto', '=https', '--max-time', '5', '--max-filesize', String(usageResponseLimit),
      '--request', 'GET', '--header', '@-', '--write-out', '\n%{http_code}', '--url', url,
    ], { cwd: homedir(), encoding: 'utf8', timeout: usageRequestTimeoutMs + 500, maxBuffer: usageResponseLimit + 4, windowsHide: true },
    (error, stdout) => resolveOutput(error ? undefined : stdout));
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(Object.entries(headers).map(([name, value]) => `${name}: ${value}\n`).join(''));
  });
  if (!raw) return { status: 0 };
  const code = /\n([1-5]\d\d)$/.exec(raw);
  if (!code) return { status: 0 };
  const status = Number(code[1]);
  try {
    return { status, data: JSON.parse(raw.slice(0, code.index)) };
  } catch {
    return { status };
  }
}
