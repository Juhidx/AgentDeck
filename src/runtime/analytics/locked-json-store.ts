import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  errorCode, isTransientFileError, quarantineCorruptFile, readBoundedFile, unlinkWithRetry, writeAtomically,
} from '../files';
import { withFileLock } from '../locks';
import { FileReadCache } from '../read-cache';
import { analyticsDirectoryExists } from './index-store';

export interface LockedJsonStoreOptions<T> {
  filePath: string;
  lockPath: string;
  maxBytes: number;
  parse: (raw: unknown) => T | undefined;
  empty: () => T;
  clock?: () => number;
  waitMs?: number;
  cache?: boolean;
}

type ParseFileOutcome<T> =
  | { status: 'missing' }
  | { status: 'ok'; value: T }
  | { status: 'corrupt'; bytes: Buffer };

/**
 * Shared lock-aware JSON persistence helper used by analytics stores.
 * Guarantees whole-file size checks, transient-error retry without quarantine,
 * and lock-protected corruption quarantine via `quarantineCorruptFile`.
 */
export class LockedJsonStore<T> {
  private readonly directory: string;
  private readonly clock: () => number;
  private readonly waitMs: number;
  private readonly readCache: FileReadCache<T> | undefined;

  constructor(private readonly options: LockedJsonStoreOptions<T>) {
    this.directory = dirname(options.filePath);
    this.clock = options.clock ?? Date.now;
    this.waitMs = options.waitMs ?? 2000;
    this.readCache = options.cache ? new FileReadCache<T>(4) : undefined;
  }

  async read(): Promise<T> {
    if (!await analyticsDirectoryExists(this.directory)) return this.options.empty();
    if (this.readCache) {
      let corrupt = false;
      try {
        const cached = await this.readCache.read(this.options.filePath, async () => {
          const result = await this.parseFile();
          if (result.status === 'ok') return result.value;
          if (result.status === 'corrupt') corrupt = true;
          throw new CacheBypassSignal();
        });
        if (cached !== undefined) return structuredClone(cached);
        if (!corrupt) return this.options.empty();
      } catch (error) {
        if (!(error instanceof CacheBypassSignal)) {
          if (!isTransientFileError(error)) throw error;
        } else if (!corrupt) {
          return this.options.empty();
        }
      }
      return withFileLock(this.options.lockPath, () => this.readLocked(), { waitMs: this.waitMs });
    }
    try {
      const result = await this.parseFile();
      if (result.status === 'missing') return this.options.empty();
      if (result.status === 'ok') return result.value;
    } catch (error) {
      if (!isTransientFileError(error)) throw error;
    }
    return withFileLock(this.options.lockPath, () => this.readLocked(), { waitMs: this.waitMs });
  }

  async readLocked(): Promise<T> {
    const result = await this.parseFile();
    if (result.status === 'missing') return this.options.empty();
    if (result.status === 'ok') return result.value;
    this.readCache?.delete(this.options.filePath);
    await quarantineCorruptFile(this.options.filePath, result.bytes, { clock: this.clock });
    return this.options.empty();
  }

  async update<R>(
    mutate: (current: T) => Promise<{ content?: string | Buffer; result: R }> | { content?: string | Buffer; result: R },
  ): Promise<R> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    return withFileLock(this.options.lockPath, async () => {
      const current = await this.readLocked();
      const { content, result } = await mutate(current);
      if (content !== undefined) {
        await writeAtomically(this.options.filePath, content);
        this.readCache?.delete(this.options.filePath);
      }
      return result;
    }, { waitMs: this.waitMs });
  }

  async clear(): Promise<boolean> {
    if (!await analyticsDirectoryExists(this.directory)) return false;
    return withFileLock(this.options.lockPath, async () => {
      try {
        await unlinkWithRetry(this.options.filePath);
        this.readCache?.delete(this.options.filePath);
        return true;
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return false;
        throw error;
      }
    }, { waitMs: this.waitMs });
  }

  private async parseFile(): Promise<ParseFileOutcome<T>> {
    let bytes: Buffer;
    try {
      bytes = (await readBoundedFile(this.options.filePath, { maxBytes: this.options.maxBytes, whole: true })).bytes;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return { status: 'missing' };
      throw error;
    }
    try {
      const parsed = this.options.parse(JSON.parse(bytes.toString('utf8')) as unknown);
      if (parsed !== undefined) return { status: 'ok', value: parsed };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    return { status: 'corrupt', bytes };
  }
}

class CacheBypassSignal extends Error {}
