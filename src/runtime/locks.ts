import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { errorCode, RuntimeError } from './files';

export class LockBusyError extends RuntimeError {}

const transientWindowsErrors = ['EBUSY', 'EPERM', 'EACCES'];
const publishContention = ['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR', ...transientWindowsErrors];
const staleStageAgeMs = 60 * 60 * 1000;
const verifyOwnerAfterMs = 60_000;
const run = promisify(execFile);

interface LockRetryOptions {
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterMs?: number;
  waitMs?: number;
  sweepStaging?: boolean;
  verifyOwnerIdentity?: boolean;
}

export async function lockIsHeld(path: string, verifyOwnerIdentity = false): Promise<boolean> {
  return !(await recoverLock(path, verifyOwnerIdentity));
}

export async function withFileLock<T>(path: string, operation: () => Promise<T>, options: LockRetryOptions = {}): Promise<T> {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(parent, '.agentdeck-lock-'));
  const name = `${process.pid}-${randomUUID()}`;
  let acquired = false;
  try {
    await mkdir(join(stage, name), { mode: 0o700 });
    const { waitMs, retries = waitMs === undefined ? 0 : Infinity, baseDelayMs = 15, maxDelayMs = 50, jitterMs = 10 } = options;
    const deadline = waitMs === undefined ? Infinity : performance.now() + waitMs;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (await tryPublishLock(stage, path, options.verifyOwnerIdentity ?? false)) {
        acquired = true;
        if (options.sweepStaging) await sweepStaleStages(parent).catch(() => undefined);
        return await operation();
      }
      const remaining = deadline - performance.now();
      if (attempt >= retries || remaining <= 0) break;
      const delay = baseDelayMs * (attempt + 1) + Math.floor(Math.random() * jitterMs);
      await setTimeout(Math.min(remaining, maxDelayMs, delay));
    }
    throw new LockBusyError(`Another AgentDeck operation holds ${path}.`);
  } finally {
    if (acquired) await removeOwner(path, name);
    else await removeOwner(stage, name).catch(() => undefined);
  }
}

async function tryPublishLock(stage: string, path: string, verifyOwnerIdentity: boolean): Promise<boolean> {
  // Retry publication races while retaining fast failure for an observed live owner.
  for (const delay of [10, 20, 0]) {
    if (!(await recoverLock(path, verifyOwnerIdentity))) return false;
    try {
      // A live, nonempty lock directory cannot be replaced by rename.
      await rename(stage, path);
      return true;
    } catch (error) {
      if (!publishContention.includes(errorCode(error) ?? '')) throw error;
      if (delay) await setTimeout(delay + Math.floor(Math.random() * 10));
    }
  }
  return false;
}

async function recoverLock(path: string, verifyOwnerIdentity = false): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (info.isFile()) return await recoverLegacyLock(path, info.mtimeMs, verifyOwnerIdentity);
    if (!info.isDirectory()) return false;
    const owners = await readdir(path, { withFileTypes: true });
    if (owners.length === 0) {
      await removeEmptyDirectory(path, true);
      return true;
    }
    const owner = owners[0];
    if (owners.length !== 1 || !owner?.isDirectory()) return false;
    const match = /^(\d+)-[a-f\d-]{36}$/.exec(owner.name);
    if (!match || !(await ownerHasExited(Number(match[1]), info.mtimeMs, verifyOwnerIdentity))) return false;
    await removeOwner(path, owner.name);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return true;
    if (errorCode(error) === 'ENOTDIR' || errorCode(error) === 'EISDIR') return false;
    if (process.platform === 'win32' && transientWindowsErrors.includes(errorCode(error) ?? '')) return false;
    throw error;
  }
}

async function recoverLegacyLock(path: string, modifiedAt: number, verifyOwnerIdentity: boolean): Promise<boolean> {
  const content = (await readFile(path, 'utf8')).trim();
  const deadOwner = /^\d+$/.test(content) && await ownerHasExited(Number(content), modifiedAt, verifyOwnerIdentity);
  // Older releases created the file before writing the PID. Allow that writer time to finish.
  if (!deadOwner && !(content === '' && Date.now() - modifiedAt > 60_000)) return false;
  const current = await lstat(path);
  if (!current.isFile() || current.mtimeMs !== modifiedAt || (await readFile(path, 'utf8')).trim() !== content) return false;
  await unlink(path);
  return true;
}

async function sweepStaleStages(parent: string): Promise<void> {
  const cutoff = Date.now() - staleStageAgeMs;
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\.agentdeck-lock-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const stage = join(parent, entry.name);
    try {
      if ((await lstat(stage)).mtimeMs < cutoff) await recoverLock(stage, true);
    } catch {
      // Cleanup is opportunistic. A concurrent acquisition may have moved this stage.
    }
  }
}

async function ownerHasExited(pid: number, acquiredAt: number, verifyOwnerIdentity: boolean): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return errorCode(error) === 'ESRCH';
  }
  if (!verifyOwnerIdentity || process.platform !== 'win32' || Date.now() - acquiredAt < verifyOwnerAfterMs) return false;
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) return false;
  try {
    const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      `([DateTimeOffset](Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`],
    { timeout: 2000, windowsHide: true });
    const startedAt = Number(stdout.trim());
    // Filesystem timestamps can be coarser than process timestamps. Require a clear gap.
    return Number.isFinite(startedAt) && startedAt > acquiredAt + 2000;
  } catch {
    // Keep ownership when the platform cannot confirm the process identity.
    return false;
  }
}

async function removeOwner(path: string, name: string): Promise<void> {
  // Remove only this owner. Another process may have already acquired the path with a different owner name.
  await removeEmptyDirectory(join(path, name));
  await removeEmptyDirectory(path, true);
}

async function removeEmptyDirectory(path: string, allowEmptyLock = false): Promise<void> {
  for (const delay of [20, 40, 80, 160, 0]) {
    try {
      await rmdir(path);
      return;
    } catch (error) {
      const code = errorCode(error) ?? '';
      if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(code)) return;
      if (process.platform !== 'win32' || !transientWindowsErrors.includes(code)) throw error;
      if (!delay) {
        if (allowEmptyLock) return;
        throw error;
      }
      await setTimeout(delay);
    }
  }
}
