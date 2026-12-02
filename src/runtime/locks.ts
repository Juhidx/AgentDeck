import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { errorCode, RuntimeError } from './files';

export class LockBusyError extends RuntimeError {}

export async function lockIsHeld(path: string): Promise<boolean> {
  return !(await recoverLock(path));
}

export async function withFileLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(parent, '.agentdeck-lock-'));
  const name = `${process.pid}-${randomUUID()}`;
  let acquired = false;
  try {
    await mkdir(join(stage, name), { mode: 0o700 });
    for (let attempt = 0; attempt < 3; attempt++) {
      // Windows can replace an existing legacy lock file when moving a directory into place.
      if (!(await recoverLock(path))) throw new LockBusyError(`Another AgentDeck operation holds ${path}.`);
      try {
        // Publish the lock and its owner together. A live, nonempty lock directory cannot be replaced.
        await rename(stage, path);
        acquired = true;
        break;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR', 'EPERM', 'EACCES', 'EBUSY'].includes(errorCode(error) ?? '')) throw error;
        if (attempt < 2) await setTimeout(10 * (attempt + 1) + Math.floor(Math.random() * 10));
      }
    }
    if (!acquired) throw new LockBusyError(`Could not acquire the AgentDeck lock at ${path}.`);
    return await operation();
  } finally {
    await removeOwner(acquired ? path : stage, name);
  }
}

async function recoverLock(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (info.isFile()) return await recoverLegacyLock(path, info.mtimeMs);
    if (!info.isDirectory()) return false;
    const owners = await readdir(path, { withFileTypes: true });
    if (owners.length === 0) {
      await removeEmptyDirectory(path, true);
      return true;
    }
    const owner = owners[0];
    if (owners.length !== 1 || !owner?.isDirectory()) return false;
    const match = /^(\d+)-[a-f\d-]{36}$/.exec(owner.name);
    if (!match || !deadProcess(Number(match[1]))) return false;
    await removeOwner(path, owner.name);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return true;
    throw error;
  }
}

async function recoverLegacyLock(path: string, modifiedAt: number): Promise<boolean> {
  const content = (await readFile(path, 'utf8')).trim();
  const deadOwner = /^\d+$/.test(content) && deadProcess(Number(content));
  // Older releases created the file before writing the PID. Allow that writer time to finish.
  if (!deadOwner && !(content === '' && Date.now() - modifiedAt > 60_000)) return false;
  const current = await lstat(path);
  if (!current.isFile() || current.mtimeMs !== modifiedAt || (await readFile(path, 'utf8')).trim() !== content) return true;
  await unlink(path).catch(error => {
    // Another new process may have reclaimed this file and published its lock directory.
    if (!['ENOENT', 'EISDIR', 'EPERM'].includes(errorCode(error) ?? '')) throw error;
  });
  return true;
}

function deadProcess(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === 'ESRCH';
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
      if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'EACCES'].includes(code)) throw error;
      if (!delay) {
        if (allowEmptyLock) return;
        throw error;
      }
      await setTimeout(delay);
    }
  }
}
