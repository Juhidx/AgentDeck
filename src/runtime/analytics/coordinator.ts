import type { CompareAnalyticsSnapshot, IndexingProgress, ProviderAnalyticsSnapshot, WeeklyEquivalentValue } from '../../shared/analytics';
import type { Provider } from '../../shared/providers';
import type { ImportedUsageOverlay } from './imported-overlay';
import { UsageAnalyticsRegistry } from './registry';
import { AnalyticsTimeline, type AnalyticsTimelineOptions } from '../../shared/analytics-timeline';
import { sameDataValue } from '../../shared/validation';
import { WeeklyValueService } from './weekly-value';

interface RefreshPass {
  controller: AbortController;
  result: Promise<ProviderAnalyticsSnapshot | undefined>;
  listeners: Set<(progress: IndexingProgress) => void>;
}

export class UsageAnalyticsCoordinator {
  private readonly liveSnapshots = new Map<Provider, ProviderAnalyticsSnapshot>();
  private readonly snapshots = new Map<Provider, ProviderAnalyticsSnapshot>();
  private readonly passes = new Map<Provider, RefreshPass>();
  private disposed = false;

  constructor(
    private readonly registry: UsageAnalyticsRegistry,
    private readonly weeklyValues = new WeeklyValueService(),
    private readonly importedOverlay?: ImportedUsageOverlay,
  ) {}

  snapshot(provider: Provider): ProviderAnalyticsSnapshot | undefined {
    return this.snapshots.get(provider);
  }

  liveSnapshot(provider: Provider): ProviderAnalyticsSnapshot | undefined {
    return this.liveSnapshots.get(provider);
  }

  async reapplyImportedOverlay(): Promise<void> {
    if (this.disposed) return;
    for (const [provider, live] of this.liveSnapshots) {
      const overlaid = await this.applyOverlay(live);
      if (this.disposed) return;
      if (this.liveSnapshots.get(provider) === live) {
        const previous = this.snapshots.get(provider);
        this.snapshots.set(provider, previous && sameDataValue(previous, overlaid) ? previous : overlaid);
      }
    }
  }

  async hydrate(provider: Provider, signal: AbortSignal): Promise<ProviderAnalyticsSnapshot | undefined> {
    const current = this.snapshot(provider);
    if (this.disposed || signal.aborted || current) return current;
    const cached = await this.registry.get(provider)?.cached?.(signal);
    if (this.disposed || signal.aborted) return;
    const refreshed = this.snapshot(provider);
    if (refreshed) return refreshed;
    if (!cached) return undefined;
    const overlaid = await this.applyOverlay(cached);
    if (this.disposed || signal.aborted) return;
    const newer = this.snapshot(provider);
    if (newer) return newer;
    this.liveSnapshots.set(provider, cached);
    this.snapshots.set(provider, overlaid);
    return overlaid;
  }

  timeline(provider: Provider, options?: AnalyticsTimelineOptions): AnalyticsTimeline | undefined {
    const buckets = this.snapshot(provider)?.buckets;
    if (buckets) return new AnalyticsTimeline(buckets, options);
  }

  async weeklyValue(provider: Provider, accountId?: string): Promise<WeeklyEquivalentValue | undefined> {
    const snapshot = this.snapshot(provider);
    if (snapshot) return this.weeklyValues.project({ snapshot, scope: { kind: 'home' } }, accountId);
  }

  compare(providers: readonly Provider[]): CompareAnalyticsSnapshot {
    const snapshots: ProviderAnalyticsSnapshot[] = [];
    for (const provider of new Set(providers)) {
      const snapshot = this.snapshot(provider);
      if (snapshot) snapshots.push(snapshot);
    }
    return { providers: snapshots };
  }

  refresh(provider: Provider, onProgress?: (progress: IndexingProgress) => void): Promise<ProviderAnalyticsSnapshot | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    const current = this.passes.get(provider);
    if (current) {
      if (onProgress) current.listeners.add(onProgress);
      return current.result;
    }

    const collector = this.registry.get(provider);
    if (!collector) return Promise.resolve(undefined);

    const controller = new AbortController();
    const signal = controller.signal;
    const listeners = new Set(onProgress ? [onProgress] : []);
    // Defer the collector until the pass is registered, including synchronous callbacks.
    const result = Promise.resolve().then(async () => {
      if (signal.aborted) return undefined;
      try {
        const snapshot = await collector.refresh({
          signal,
          reportProgress: progress => {
            for (const listener of listeners) {
              if (signal.aborted) break;
              try {
                listener(progress);
              } catch {
                // A failed consumer must not stop indexing or other progress listeners.
                listeners.delete(listener);
              }
            }
          },
        });
        if (signal.aborted) return undefined;
        if (snapshot.provider !== provider) throw new Error('Analytics collector returned a different provider.');
        const previousLive = this.liveSnapshots.get(provider);
        const stableLive = previousLive && sameDataValue(previousLive, snapshot) ? previousLive : snapshot;
        const overlaid = await this.applyOverlay(stableLive);
        if (signal.aborted) return undefined;
        const previousOverlaid = this.snapshots.get(provider);
        const stableOverlaid = previousOverlaid && sameDataValue(previousOverlaid, overlaid) ? previousOverlaid : overlaid;
        this.liveSnapshots.set(provider, stableLive);
        this.snapshots.set(provider, stableOverlaid);
        return stableOverlaid;
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }).finally(() => {
      listeners.clear();
      if (this.passes.get(provider)?.controller === controller) this.passes.delete(provider);
    });
    this.passes.set(provider, { controller, result, listeners });
    return result;
  }

  cancel(provider: Provider): void {
    const pass = this.passes.get(provider);
    this.passes.delete(provider);
    pass?.controller.abort();
  }

  invalidate(provider: Provider): void {
    this.liveSnapshots.delete(provider);
    this.snapshots.delete(provider);
    this.cancel(provider);
  }

  dispose(): void {
    this.disposed = true;
    for (const provider of this.passes.keys()) this.cancel(provider);
    this.liveSnapshots.clear();
    this.snapshots.clear();
    this.registry.dispose();
  }

  private async applyOverlay(snapshot: ProviderAnalyticsSnapshot): Promise<ProviderAnalyticsSnapshot> {
    if (!this.importedOverlay) return snapshot;
    return this.importedOverlay(snapshot);
  }
}
