import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { IndexedAnalyticsProvider, IndexingProgress, LocalDataInventoryEntry, ProviderAnalyticsSnapshot } from '../../shared/analytics';
import { errorCode, FileReplacedError, localDirectory, readBoundedFile, unlinkWithRetry } from '../files';
import { withFileLock } from '../locks';
import { isIndexProvider, type AnalyticsIndexTarget } from './index-schema';
import { analyticsDirectory, analyticsDirectoryExists, AnalyticsIndexStore } from './index-store';
import type { UsageAnalyticsRegistry } from './registry';

interface ManagedFile {
  name: string;
  category: LocalDataInventoryEntry['category'];
  target?: AnalyticsIndexTarget;
}

export type AnalyticsClearScope =
  | { category: 'index' | 'quarantine'; provider?: IndexedAnalyticsProvider }
  | { category: 'preferences' | 'pricing' | 'advice' | 'milestones' | 'imported' };

export const indexedAnalyticsProviders: readonly IndexedAnalyticsProvider[] = ['codex', 'claude', 'antigravity'];

export async function rebuildAnalyticsIndices(
  registry: Pick<UsageAnalyticsRegistry, 'get'>,
  providers: readonly IndexedAnalyticsProvider[],
  options: { signal?: AbortSignal; onProgress?: (provider: IndexedAnalyticsProvider, progress: IndexingProgress) => void } = {},
): Promise<{ provider: IndexedAnalyticsProvider; snapshot: ProviderAnalyticsSnapshot }[]> {
  const signal = options.signal ?? new AbortController().signal;
  const results: { provider: IndexedAnalyticsProvider; snapshot: ProviderAnalyticsSnapshot }[] = [];
  for (const provider of providers) {
    signal.throwIfAborted();
    const collector = registry.get(provider);
    if (!collector) continue;
    const snapshot = await collector.refresh({
      signal, rebuild: true,
      reportProgress: progress => options.onProgress?.(provider, progress),
    });
    results.push({ provider, snapshot });
  }
  return results;
}

function managedFile(name: string): ManagedFile | undefined {
  const match = /^(claude|codex|antigravity)-([a-f0-9]{64})\.index\.json(?:\.corrupt-(\d{1,15}))?$/.exec(name);
  if (match && isIndexProvider(match[1]) && match[2]) {
    return { name, category: match[3] ? 'quarantine' : 'index', target: { provider: match[1], homeHash: match[2] } };
  }
  if (name === 'salt.key') return { name, category: 'salt' };
  if (name === 'preferences.json') return { name, category: 'preferences' };
  if (name === 'pricing-cache.json') return { name, category: 'pricing' };
  if (name === 'advice-feedback.json') return { name, category: 'advice' };
  if (name === 'milestones.json') return { name, category: 'milestones' };
  if (name === 'origin.id') return { name, category: 'salt' };
  if (/^(?:preferences|pricing-cache|advice-feedback|milestones|ledgers)\.json\.corrupt-\d{1,15}$/.test(name)) {
    return { name, category: 'quarantine' };
  }
}

export class AnalyticsMaintenance {
  private readonly indices: AnalyticsIndexStore;

  constructor(private readonly directory = analyticsDirectory()) {
    this.indices = new AnalyticsIndexStore(directory);
  }

  async inventory(): Promise<LocalDataInventoryEntry[]> {
    const groups = new Map<string, LocalDataInventoryEntry>();
    for (const file of await this.managedFiles()) {
      try {
        const path = join(this.directory, file.name);
        const info = await lstat(path);
        if (!info.isFile()) continue;
        const provider = file.target?.provider;
        const key = `${file.category}:${provider ?? ''}`;
        const modifiedAt = info.mtime.toISOString();
        const existing = groups.get(key);
        const version = await this.schemaVersion(file, path);
        const entry: LocalDataInventoryEntry = existing ?? {
          category: file.category, location: 'agentdeck-analytics', bytes: 0, count: 0,
          network: file.category === 'pricing' ? 'manual-pricing-refresh' : 'none',
          ...(provider ? { provider } : {}),
          ...(version === undefined ? {} : { schemaVersion: version }),
          fileModifiedRange: { oldest: modifiedAt, newest: modifiedAt },
        };
        if (existing && existing.schemaVersion !== version) delete entry.schemaVersion;
        entry.count++;
        entry.bytes += info.size;
        const dates = entry.fileModifiedRange;
        if (dates && modifiedAt < dates.oldest) dates.oldest = modifiedAt;
        if (dates && modifiedAt > dates.newest) dates.newest = modifiedAt;
        groups.set(key, entry);
      } catch (error) {
        if (errorCode(error) !== 'ENOENT' && !(error instanceof FileReplacedError)) throw error;
      }
    }
    return [...groups.values()];
  }

  async clear(scope: AnalyticsClearScope): Promise<number> {
    let count = 0;
    for (const file of await this.managedFiles()) {
      if (file.category !== scope.category ||
          ('provider' in scope && scope.provider && file.target?.provider !== scope.provider)) continue;
      const removed = file.category === 'index' && file.target
        ? await this.indices.clear(file.target)
        : await this.clearFile(file);
      if (removed) count++;
    }
    return count;
  }

  private async schemaVersion(file: ManagedFile, path: string): Promise<number | undefined> {
    if (file.category === 'salt' || file.category === 'quarantine') return undefined;
    // Managed JSON files put the version first. Inventory only needs that header.
    const { bytes } = await readBoundedFile(path, { maxBytes: 128 });
    const match = /^\s*\{\s*"schemaVersion"\s*:\s*(\d{1,9})\s*[,}]/.exec(bytes.toString('utf8'));
    if (match) return Number(match[1]);
  }

  private async managedFiles(): Promise<ManagedFile[]> {
    if (!await analyticsDirectoryExists(this.directory)) return [];
    const top = (await localDirectory(this.directory)).flatMap(entry => {
      const file = entry.isFile() && managedFile(entry.name);
      return file ? [file] : [];
    });
    const importedDir = join(this.directory, 'imported');
    if (await analyticsDirectoryExists(importedDir)) {
      for (const entry of await localDirectory(importedDir)) {
        if (!entry.isFile()) continue;
        if (entry.name === 'imported-bundles.json') {
          top.push({ name: join('imported', entry.name), category: 'imported' });
        } else if (/^imported-bundles\.json\.corrupt-\d{1,15}$/.test(entry.name)) {
          top.push({ name: join('imported', entry.name), category: 'quarantine' });
        }
      }
    }
    return top;
  }

  private async clearFile(file: ManagedFile): Promise<boolean> {
    const lock = file.target ? `${file.target.provider}-${file.target.homeHash}.index.lock` : '.state.lock';
    await analyticsDirectoryExists(this.directory);
    return withFileLock(join(this.directory, lock), async () => {
      const path = join(this.directory, file.name);
      try {
        if (!(await lstat(path)).isFile()) return false;
        await unlinkWithRetry(path);
        return true;
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
        return false;
      }
    }, { waitMs: 2000 });
  }
}
