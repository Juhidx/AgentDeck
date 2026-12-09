import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, unlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import { errorCode, removeEmptyDirectoryWithRetry, RuntimeError } from './files';
import { processStartedAt, processStatus } from './processes';

export class LockBusyError extends RuntimeError {}

const transientWindowsErrors = ['EBUSY', 'EPERM', 'EACCES'];
const publishContention = ['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR', ...transientWindowsErrors];
const staleStageAgeMs = 60 * 60 * 1000;
const verifyOwnerAfterMs = 60_000;
const expiredLeaseAgeMs = 5 * 60 * 1000;
const leaseFile = 'heartbeat';
const ownerName = /^(\d+)-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

interface LockRetryOptions {
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterMs?: number;
  waitMs?: number;
  sweepStaging?: boolean;
  verifyOwnerIdentity?: boolean;
  lease?: boolean;
}

interface FileLockDependencies {
  monotonicNow: () => number;
  wallNow: () => number;
  wait: (ms: number) => Promise<void>;
  random: () => number;
  processStatus: typeof processStatus;
  processStartedAt: typeof processStartedAt;
}

export class FileLockService {
  private readonly stageSweeps = new Map<string, number>();
  private readonly dependencies: FileLockDependencies;

  constructor(dependencies: Partial<FileLockDependencies> = {}) {
    this.dependencies = {
      monotonicNow: () => performance.now(),
      wallNow: Date.now,
      wait: setTimeout,
      random: Math.random,
      processStatus,
      processStartedAt,
      ...dependencies,
    };
  }

  async lockIsHeld(path: string, verifyOwnerIdentity = false): Promise<boolean> {
    return !(await this.recoverLock(path, verifyOwnerIdentity));
  }

  async withFileLock<T>(path: string, operation: (renewLease: () => Promise<void>) => Promise<T>,
    options: LockRetryOptions = {}): Promise<T> {
    const parent = dirname(path);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(parent, '.agentdeck-lock-'));
    const name = `${process.pid}-${randomUUID()}`;
    let acquired = false;
    try {
      await mkdir(join(stage, name), { mode: 0o700 });
      if (options.lease) await writeFile(join(stage, name, leaseFile), '', { flag: 'wx', mode: 0o600 });
      const { waitMs, retries = waitMs === undefined ? 0 : Infinity, baseDelayMs = 15, maxDelayMs = 50, jitterMs = 10 } = options;
      const deadline = waitMs === undefined ? Infinity : this.dependencies.monotonicNow() + waitMs;
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (await this.tryPublishLock(stage, path, options.verifyOwnerIdentity ?? false)) {
          acquired = true;
          if (options.sweepStaging || this.shouldSweepStages(parent)) await this.sweepStaleStages(parent).catch(() => undefined);
          return await operation(async () => {
            if (!options.lease) return;
            const now = new Date(this.dependencies.wallNow());
            // A replaced lock has a different owner directory. Never renew a successor's lease.
            await utimes(join(path, name, leaseFile), now, now);
          });
        }
        const remaining = deadline - this.dependencies.monotonicNow();
        if (attempt >= retries || remaining <= 0) break;
        const delay = Math.min(maxDelayMs, baseDelayMs * (attempt + 1)) + Math.floor(this.dependencies.random() * jitterMs);
        await this.dependencies.wait(Math.min(remaining, delay));
      }
      throw new LockBusyError(`Another AgentDeck operation holds ${path}.`);
    } finally {
      if (acquired) await removeOwner(path, name, options.lease);
      else await removeOwner(stage, name, options.lease).catch(() => undefined);
    }
  }

  private async tryPublishLock(stage: string, path: string, verifyOwnerIdentity: boolean): Promise<boolean> {
    // Retry publication races while retaining fast failure for an observed live owner.
    for (const delay of [10, 20, 0]) {
      if (!(await this.recoverLock(path, verifyOwnerIdentity))) return false;
      try {
        // A live, nonempty lock directory cannot be replaced by rename.
        await rename(stage, path);
        return true;
      } catch (error) {
        if (!publishContention.includes(errorCode(error) ?? '')) throw error;
        if (delay) await this.dependencies.wait(delay + Math.floor(this.dependencies.random() * 10));
      }
    }
    return false;
  }

  private async recoverLock(path: string, verifyOwnerIdentity = false): Promise<boolean> {
    try {
      const info = await lstat(path);
      if (info.isFile()) return await this.recoverLegacyLock(path, info.mtimeMs, verifyOwnerIdentity);
      if (!info.isDirectory()) return false;
      const owners = await readdir(path, { withFileTypes: true });
      if (owners.length === 0) {
        await removeEmptyDirectory(path, true);
        return true;
      }
      const owner = owners[0];
      if (owners.length !== 1 || !owner?.isDirectory()) return false;
      const match = ownerName.exec(owner.name);
      if (!match) return false;
      const heartbeat = join(path, owner.name, leaseFile);
      const lease = verifyOwnerIdentity ? await leaseStamp(heartbeat) : undefined;
      if (!(await this.ownerHasExited(Number(match[1]), info.mtimeMs, verifyOwnerIdentity, lease))) return false;
      if (lease !== undefined && await leaseStamp(heartbeat) !== lease) return false;
      await removeOwner(path, owner.name, true);
      return true;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return true;
      if (errorCode(error) === 'ENOTDIR' || errorCode(error) === 'EISDIR') return false;
      if (process.platform === 'win32' && transientWindowsErrors.includes(errorCode(error) ?? '')) return false;
      throw error;
    }
  }

  private async recoverLegacyLock(path: string, modifiedAt: number, verifyOwnerIdentity: boolean): Promise<boolean> {
    const content = (await readFile(path, 'utf8')).trim();
    const deadOwner = /^\d+$/.test(content) && await this.ownerHasExited(Number(content), modifiedAt, verifyOwnerIdentity);
    // Older releases created the file before writing the PID. Allow that writer time to finish.
    if (!deadOwner && !(content === '' && this.dependencies.wallNow() - modifiedAt > 60_000)) return false;
    const current = await lstat(path);
    if (!current.isFile() || current.mtimeMs !== modifiedAt || (await readFile(path, 'utf8')).trim() !== content) return false;
    try {
      await unlink(path);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return true;
      // Darwin can report EPERM when the path is already another process's directory.
      if (errorCode(error) === 'EISDIR' || errorCode(error) === 'EPERM') return false;
      throw error;
    }
    return true;
  }

  private async sweepStaleStages(parent: string): Promise<void> {
    const cutoff = this.dependencies.wallNow() - staleStageAgeMs;
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\.agentdeck-lock-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
      const stage = join(parent, entry.name);
      try {
        const info = await lstat(stage);
        if (!info.isDirectory() || info.mtimeMs >= cutoff) continue;
        const owners = await readdir(stage, { withFileTypes: true });
        if (!owners.length) await removeEmptyDirectory(stage);
        else if (owners.length === 1 && owners[0]?.isDirectory() && ownerName.test(owners[0].name)) {
          await removeOwner(stage, owners[0].name, true);
        }
      } catch {
        // Cleanup is opportunistic. A concurrent acquisition may have moved this stage.
      }
    }
  }

  private shouldSweepStages(parent: string): boolean {
    // Sample short-lived hook processes without scanning a shared directory on every beat.
    if (this.dependencies.random() >= 1 / 128) return false;
    const now = this.dependencies.wallNow();
    if (now - (this.stageSweeps.get(parent) ?? 0) < staleStageAgeMs) return false;
    if (this.stageSweeps.size >= 128) this.stageSweeps.clear();
    this.stageSweeps.set(parent, now);
    return true;
  }

  private async ownerHasExited(pid: number, acquiredAt: number, verifyOwnerIdentity: boolean, lease?: number): Promise<boolean> {
    const status = this.dependencies.processStatus(pid);
    if (status === 'exited') return true;
    if (status === 'unknown') return false;
    if (!verifyOwnerIdentity || this.dependencies.wallNow() - (lease ?? acquiredAt) < verifyOwnerAfterMs) return false;
    const expiredLease = lease !== undefined && this.dependencies.wallNow() - lease >= expiredLeaseAgeMs;
    const startedAt = await this.dependencies.processStartedAt(pid);
    // Filesystem timestamps and POSIX `ps lstart` can be coarser than process timestamps. Require a clear gap.
    return startedAt === undefined ? expiredLease : startedAt > acquiredAt + 2000;
  }
}

const fileLocks = new FileLockService();

export function lockIsHeld(path: string, verifyOwnerIdentity = false): Promise<boolean> {
  return fileLocks.lockIsHeld(path, verifyOwnerIdentity);
}

export function withFileLock<T>(path: string, operation: (renewLease: () => Promise<void>) => Promise<T>,
  options: LockRetryOptions = {}): Promise<T> {
  return fileLocks.withFileLock(path, operation, options);
}

async function leaseStamp(path: string): Promise<number | undefined> {
  try {
    const info = await lstat(path);
    if (info.isFile()) return info.mtimeMs;
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

async function removeOwner(path: string, name: string, hasLease = false): Promise<void> {
  // Remove only this owner. Another process may have already acquired the path with a different owner name.
  const owner = join(path, name);
  if (hasLease) await unlink(join(owner, leaseFile)).catch(error => {
    if (errorCode(error) !== 'ENOENT') throw error;
  });
  await removeEmptyDirectory(owner);
  await removeEmptyDirectory(path, true);
}

async function removeEmptyDirectory(path: string, allowEmptyLock = false): Promise<void> {
  try {
    await removeEmptyDirectoryWithRetry(path);
  } catch (error) {
    const code = errorCode(error) ?? '';
    if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(code)) return;
    if (allowEmptyLock && process.platform === 'win32' && transientWindowsErrors.includes(code)) return;
    throw error;
  }
}
