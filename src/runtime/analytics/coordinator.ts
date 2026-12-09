import type { IndexingProgress, ProviderAnalyticsSnapshot } from '../../shared/analytics';
import type { Provider } from '../../shared/providers';
import { UsageAnalyticsRegistry } from './registry';

interface RefreshPass {
  controller: AbortController;
  result: Promise<ProviderAnalyticsSnapshot | undefined>;
}

export class UsageAnalyticsCoordinator {
  private readonly snapshots = new Map<Provider, ProviderAnalyticsSnapshot>();
  private readonly passes = new Map<Provider, RefreshPass>();

  constructor(private readonly registry: UsageAnalyticsRegistry) {}

  snapshot(provider: Provider): ProviderAnalyticsSnapshot | undefined {
    return this.snapshots.get(provider);
  }

  refresh(provider: Provider, onProgress?: (progress: IndexingProgress) => void): Promise<ProviderAnalyticsSnapshot | undefined> {
    const current = this.passes.get(provider);
    if (current) return current.result;

    const collector = this.registry.get(provider);
    if (!collector) return Promise.resolve(undefined);

    const controller = new AbortController();
    const signal = controller.signal;
    // Defer the collector until the pass is registered, including synchronous callbacks.
    const result = Promise.resolve().then(async () => {
      if (signal.aborted) return undefined;
      try {
        const snapshot = await collector.refresh({
          signal,
          reportProgress: progress => {
            if (!signal.aborted) onProgress?.(progress);
          },
        });
        if (signal.aborted) return undefined;
        if (snapshot.provider !== provider) throw new Error('Analytics collector returned a different provider.');
        this.snapshots.set(provider, snapshot);
        return snapshot;
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }).finally(() => {
      if (this.passes.get(provider)?.controller === controller) this.passes.delete(provider);
    });
    this.passes.set(provider, { controller, result });
    return result;
  }

  cancel(provider: Provider): void {
    const pass = this.passes.get(provider);
    this.passes.delete(provider);
    pass?.controller.abort();
  }

  invalidate(provider: Provider): void {
    this.snapshots.delete(provider);
    this.cancel(provider);
  }

  dispose(): void {
    for (const provider of this.passes.keys()) this.cancel(provider);
    this.snapshots.clear();
  }
}
