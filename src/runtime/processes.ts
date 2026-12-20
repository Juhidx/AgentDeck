import { execFile } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { sanitizedChildEnv } from './child-environment';
import { errorCode } from './files';

const startedAtCacheTtlMs = 10_000;
const startedAtCacheLimit = 64;
const startedAtCache = new Map<number, { startedAt: number; cachedAt: number }>();
const startedAtInFlight = new Map<number, Promise<number | undefined>>();

export function isProcessId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff;
}

export function processStatus(pid: number): 'running' | 'denied' | 'exited' | 'unknown' {
  if (!isProcessId(pid)) return 'unknown';
  try {
    process.kill(pid, 0);
    return 'running';
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EPERM') return 'denied';
    if (code === 'ESRCH') return 'exited';
    return 'unknown';
  }
}

export function isPidAlive(pid: number): boolean {
  const status = processStatus(pid);
  return status === 'running' || status === 'denied';
}

export function clearProcessStartedAtCache(): void {
  startedAtCache.clear();
  startedAtInFlight.clear();
}

export async function processStartedAt(pid: number): Promise<number | undefined> {
  if (!isProcessId(pid)) return;
  // Avoid spawning powershell.exe / ps just to query the current Node process's start time.
  if (pid === process.pid) return Math.round(performance.timeOrigin);
  const cached = startedAtCache.get(pid);
  if (cached) {
    if (Date.now() - cached.cachedAt < startedAtCacheTtlMs) {
      if (processStatus(pid) === 'exited') {
        startedAtCache.delete(pid);
        return;
      }
      return cached.startedAt;
    }
    startedAtCache.delete(pid);
  }
  const inFlight = startedAtInFlight.get(pid);
  if (inFlight) return inFlight;
  const lookup = (process.platform === 'win32' ? windowsProcessStartedAt(pid) : posixProcessStartedAt(pid))
    .then(startedAt => {
      if (startedAt !== undefined) {
        if (startedAtCache.size >= startedAtCacheLimit) startedAtCache.clear();
        startedAtCache.set(pid, { startedAt, cachedAt: Date.now() });
      }
      return startedAt;
    })
    .finally(() => {
      if (startedAtInFlight.get(pid) === lookup) startedAtInFlight.delete(pid);
    });
  startedAtInFlight.set(pid, lookup);
  return lookup;
}

export async function windowsProcessStartedAt(pid: number): Promise<number | undefined> {
  const systemRoot = process.env.SystemRoot;
  if (process.platform !== 'win32' || !isProcessId(pid) || !systemRoot || !isAbsolute(systemRoot)) return;
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = `([DateTimeOffset](Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`;
  return new Promise<number | undefined>(resolve => {
    execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', command],
      { env: sanitizedChildEnv(), encoding: 'utf8', timeout: 6000, windowsHide: true }, (error, stdout) => {
        const startedAt = Number(stdout?.trim());
        resolve(!error && Number.isSafeInteger(startedAt) && startedAt > 0 ? startedAt : undefined);
      });
  }).catch(() => undefined);
}

async function posixProcessStartedAt(pid: number): Promise<number | undefined> {
  const env = { ...sanitizedChildEnv(), LC_ALL: 'C', TZ: 'UTC' };
  for (const ps of ['/bin/ps', 'ps']) {
    const startedAt = await new Promise<number | 'missing' | undefined>(resolve => {
      execFile(ps, ['-o', 'lstart=', '-p', String(pid)], { env, encoding: 'utf8', timeout: 4000 }, (error, stdout) => {
        if (error) return resolve(errorCode(error) === 'ENOENT' ? 'missing' : undefined);
        const text = stdout.trim();
        const parsed = text ? Date.parse(`${text} UTC`) : NaN;
        resolve(Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined);
      });
    }).catch(() => undefined);
    if (startedAt !== 'missing') return startedAt;
  }
}
