import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AnalyticsUtcHourIndexV1 } from '../../shared/analytics';
import { object } from '../../shared/validation';
import { compactJson, errorCode, FileReplacedError, quarantineCorruptFile, readBoundedFile, RuntimeError, unlinkWithRetry, writeAtomically } from '../files';
import { withFileLock } from '../locks';
import { agentDeckHome } from '../paths';
import { FileReadCache } from '../read-cache';
import { isAnalyticsIndex, isIndexTarget, type AnalyticsIndexTarget } from './index-schema';

const maxIndexBytes = 64 * 1024 * 1024;

export function analyticsDirectory(): string {
  return join(agentDeckHome(), 'analytics');
}

export async function analyticsDirectoryExists(directory: string): Promise<boolean> {
  try {
    if (!(await lstat(directory)).isDirectory()) throw new RuntimeError('Expected a local analytics directory.');
    return true;
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    return false;
  }
}

export function indexFileName(target: AnalyticsIndexTarget): string {
  if (!isIndexTarget(target)) throw new RuntimeError('Invalid analytics index target.');
  return `${target.provider}-${target.homeHash}.index.json`;
}

type NextCheckpoint = (current: AnalyticsUtcHourIndexV1 | undefined) => Promise<AnalyticsUtcHourIndexV1 | undefined>;

export class AnalyticsIndexStore {
  private readonly readCache = new FileReadCache<AnalyticsUtcHourIndexV1>(16);

  constructor(private readonly directory = analyticsDirectory()) {}

  async read(target: AnalyticsIndexTarget): Promise<AnalyticsUtcHourIndexV1 | undefined> {
    const path = join(this.directory, indexFileName(target));
    await analyticsDirectoryExists(this.directory);
    // Atomic replacements let readers hydrate from the last checkpoint while a rebuild runs.
    let corrupt = false;
    try {
      const cached = await this.readCache.read(path, async () => {
        const current = await this.readCheckpoint(path, target);
        if (current && 'index' in current) return current.index;
        if (current && 'corrupt' in current) corrupt = true;
        throw new IndexCacheBypass();
      });
      if (cached !== undefined) return cached;
      if (!corrupt) return undefined;
    } catch (error) {
      if (error instanceof IndexCacheBypass) {
        if (!corrupt) return undefined;
      } else {
        const code = errorCode(error);
        const sharingError = process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY');
        if (!(error instanceof FileReplacedError) && !sharingError) throw error;
      }
    }
    // A concurrent replacement might have fixed the file before quarantine acquires the lock.
    return this.lock(target, () => this.readLocked(path, target));
  }

  update(target: AnalyticsIndexTarget, nextCheckpoint: NextCheckpoint, signal?: AbortSignal): Promise<AnalyticsUtcHourIndexV1 | undefined> {
    return this.write(target, nextCheckpoint, false, signal);
  }

  rebuild(target: AnalyticsIndexTarget, build: () => Promise<AnalyticsUtcHourIndexV1>, signal?: AbortSignal): Promise<AnalyticsUtcHourIndexV1 | undefined> {
    return this.write(target, build, true, signal);
  }

  async clear(target: AnalyticsIndexTarget): Promise<boolean> {
    if (!await analyticsDirectoryExists(this.directory)) return false;
    return this.lock(target, async () => {
      const path = join(this.directory, indexFileName(target));
      try {
        if (!(await lstat(path)).isFile()) return false;
        await unlinkWithRetry(path);
        this.readCache.delete(path);
        return true;
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return false;
        throw error;
      }
    });
  }

  private async write(target: AnalyticsIndexTarget, nextCheckpoint: NextCheckpoint, rebuild: boolean,
    signal?: AbortSignal): Promise<AnalyticsUtcHourIndexV1 | undefined> {
    signal?.throwIfAborted();
    return this.lock(target, async () => {
      signal?.throwIfAborted();
      const path = join(this.directory, indexFileName(target));
      const current = await this.readLocked(path, target);
      const next = await nextCheckpoint(rebuild ? undefined : current);
      signal?.throwIfAborted();
      if (!next) return current;
      if (!isAnalyticsIndex(next, target)) throw new RuntimeError('Invalid analytics checkpoint.');
      const content = compactJson(next);
      if (Buffer.byteLength(content) > maxIndexBytes) throw new RuntimeError('The analytics checkpoint exceeds 64 MiB.');
      await writeAtomically(path, content, { beforePublish: async () => { signal?.throwIfAborted(); } });
      this.readCache.delete(path);
      return next;
    });
  }

  private async lock<T>(target: AnalyticsIndexTarget, operation: () => Promise<T>): Promise<T> {
    const name = indexFileName(target).replace(/\.json$/, '.lock');
    await analyticsDirectoryExists(this.directory);
    return withFileLock(join(this.directory, name), operation, { waitMs: 2000 });
  }

  private async readLocked(path: string, target: AnalyticsIndexTarget): Promise<AnalyticsUtcHourIndexV1 | undefined> {
    const current = await this.readCheckpoint(path, target);
    if (!current || 'index' in current) return current?.index;
    this.readCache.delete(path);
    await quarantineCorruptFile(path, current.corrupt);
  }

  private async readCheckpoint(path: string, target: AnalyticsIndexTarget): Promise<
    { index: AnalyticsUtcHourIndexV1 } | { corrupt: Buffer } | undefined
  > {
    let bytes: Buffer;
    try {
      ({ bytes } = await readBoundedFile(path, { maxBytes: maxIndexBytes, whole: true }));
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const version = object(decoded)?.schemaVersion;
    if (typeof version === 'number' && version > 1) {
      throw new RuntimeError('The analytics checkpoint requires a newer AgentDeck version.');
    }
    return isAnalyticsIndex(decoded, target) ? { index: decoded } : { corrupt: bytes };
  }
}

class IndexCacheBypass extends Error {}
