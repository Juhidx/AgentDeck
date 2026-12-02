import { open } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import { UsageQuotaSnapshot } from '../../shared/quotas';
import { json, object, writeAtomically } from '../files';
import { LockBusyError, withFileLock } from '../locks';

export interface QuotaCollection<T> {
  snapshot: T;
  retryAt?: number;
}

interface CacheEntry<T> extends QuotaCollection<T> {
  checkedAt: number;
  lastAvailable?: T;
}

interface CacheOptions<T> {
  busySnapshot: T;
  staleOnTimeout?: boolean;
  waitMs?: number;
  clock?: () => number;
  retainLastAvailable?: boolean;
  retainAcrossScopes?: boolean;
}

const maxCacheBytes = 64 * 1024;
const maxScopes = 8;
const scopeRetentionMs = 24 * 60 * 60 * 1000;

export class SharedQuotaCache<T extends UsageQuotaSnapshot> {
  constructor(
    private readonly file: string,
    private readonly parseSnapshot: (value: unknown) => T | undefined,
    private readonly options: CacheOptions<T>,
  ) {}

  async load(maxAgeMs: number, collect: () => Promise<QuotaCollection<T> | undefined>, scope?: string): Promise<T> {
    const freshAfter = this.now() - maxAgeMs;
    const cached = await this.readFresh(freshAfter, scope);
    if (cached) return cached.snapshot;

    const waitUntil = performance.now() + (this.options.waitMs ?? 2000);
    let collection: Promise<QuotaCollection<T> | undefined> | undefined;
    const readSource = () => collection ??= collect();
    for (;;) {
      try {
        return await withFileLock(`${this.file}.lock`, async () => {
          const latest = await this.readFresh(freshAfter, scope);
          if (latest) return latest.snapshot;
          const result = await readSource();
          if (!result) return this.options.busySnapshot;
          const lastAvailable = this.options.retainLastAvailable && result.snapshot.status !== 'available'
            ? this.options.retainAcrossScopes ? await this.readLatestAvailable() : await this.readLastAvailable(scope) : undefined;
          await this.publish({ ...result, checkedAt: this.now(), ...(lastAvailable && { lastAvailable }) }, scope).catch(() => undefined);
          return result.snapshot;
        });
      } catch (error) {
        const latest = await this.readFresh(freshAfter, scope);
        if (latest) return latest.snapshot;
        if (!(error instanceof LockBusyError)) return (await readSource())?.snapshot ?? this.options.busySnapshot;
        if (performance.now() >= waitUntil) {
          const previous = this.options.staleOnTimeout ? await this.readEntry(scope) : undefined;
          return previous?.snapshot ?? this.options.busySnapshot;
        }
        await setTimeout(50);
      }
    }
  }

  async readLastAvailable(scope?: string): Promise<T | undefined> {
    const entry = await this.readEntry(scope);
    if (entry?.snapshot.status === 'available') return entry.snapshot;
    return entry?.lastAvailable;
  }

  async readLatestAvailable(): Promise<T | undefined> {
    const envelope = await this.readEnvelope();
    const now = this.now();
    let latest: T | undefined;
    for (const raw of [envelope, ...Object.values(object(envelope?.entries) ?? {})]) {
      const entry = this.parseEntry(raw, now);
      const snapshot = entry?.snapshot.status === 'available' ? entry.snapshot : entry?.lastAvailable;
      if (snapshot?.status === 'available' && (latest?.status !== 'available' ||
          Date.parse(snapshot.observedAt) > Date.parse(latest.observedAt))) latest = snapshot;
    }
    return latest;
  }

  private now(): number {
    return (this.options.clock ?? Date.now)();
  }

  private async readEntry(scope: string | undefined): Promise<CacheEntry<T> | undefined> {
    const envelope = await this.readEnvelope();
    return this.parseEntry(scope === undefined ? envelope : object(envelope?.entries)?.[scope], this.now());
  }

  private async readFresh(freshAfter: number, scope: string | undefined): Promise<CacheEntry<T> | undefined> {
    const entry = await this.readEntry(scope);
    if (!entry) return;
    const now = this.now();
    if (entry.retryAt !== undefined) return entry.retryAt > now ? entry : undefined;
    if (entry.checkedAt <= freshAfter) return;
    if (entry.snapshot.status === 'available' && entry.snapshot.windows.some(window => {
      const reset = Date.parse(window.resetsAt ?? '');
      return reset > entry.checkedAt && reset <= now;
    })) return;
    return entry;
  }

  private parseEntry(value: unknown, now: number): CacheEntry<T> | undefined {
    const envelope = object(value);
    if (typeof envelope?.checkedAt !== 'number' || !Number.isSafeInteger(envelope.checkedAt) ||
        envelope.checkedAt < 0 || envelope.checkedAt > now) return;
    const snapshot = this.parseSnapshot(envelope.snapshot);
    if (!snapshot) return;
    const retryAt = envelope.retryAt;
    if (retryAt !== undefined && (typeof retryAt !== 'number' || !Number.isFinite(retryAt) ||
        retryAt < envelope.checkedAt || retryAt > envelope.checkedAt + scopeRetentionMs)) return;
    const lastAvailable = this.options.retainLastAvailable ? this.parseSnapshot(envelope.lastAvailable) : undefined;
    return { checkedAt: envelope.checkedAt, snapshot, ...(retryAt !== undefined && { retryAt }),
      ...(lastAvailable?.status === 'available' && { lastAvailable }) };
  }

  private async readEnvelope(): Promise<Record<string, unknown> | undefined> {
    try {
      const file = await open(this.file, 'r');
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > maxCacheBytes) return;
        const buffer = Buffer.alloc(info.size);
        const { bytesRead } = await file.read(buffer);
        return object(JSON.parse(buffer.toString('utf8', 0, bytesRead)));
      } finally {
        await file.close();
      }
    } catch {
      // The next successful collection can replace a missing or damaged cache.
    }
  }

  private async publish(entry: CacheEntry<T>, scope: string | undefined): Promise<void> {
    if (scope === undefined) {
      await writeAtomically(this.file, json({ schemaVersion: 1, ...entry }));
      return;
    }

    const envelope = await this.readEnvelope();
    const recent = Object.entries(object(envelope?.entries) ?? {}).flatMap(([key, value]) => {
      if (key === scope || !/^[a-f0-9]{64}$/.test(key)) return [];
      const cached = this.parseEntry(value, entry.checkedAt);
      return cached && entry.checkedAt - cached.checkedAt < scopeRetentionMs ? [[key, cached] as const] : [];
    }).sort((left, right) => right[1].checkedAt - left[1].checkedAt);
    const entries = Object.fromEntries([[scope, entry], ...recent.slice(0, maxScopes - 1)]);
    await writeAtomically(this.file, json({ schemaVersion: 1, entries }));
  }
}
