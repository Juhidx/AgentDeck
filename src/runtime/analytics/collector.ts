import type { AnalyticsUtcHourIndexV1, IndexedAnalyticsProvider, IndexingProgress, ProviderAnalyticsSnapshot } from '../../shared/analytics';
import type { Provider } from '../../shared/providers';
import type { AnalyticsIndexTarget } from './index-schema';
import { AnalyticsIndexStore } from './index-store';

export interface AnalyticsRefresh {
  signal: AbortSignal;
  reportProgress(progress: IndexingProgress): void;
}

export interface UsageAnalyticsCollector {
  readonly provider: Provider;
  refresh(request: AnalyticsRefresh): Promise<ProviderAnalyticsSnapshot>;
}


export abstract class IncrementalLogAnalyticsCollector implements UsageAnalyticsCollector {
  protected constructor(readonly provider: IndexedAnalyticsProvider, private readonly store = new AnalyticsIndexStore()) {}

  async refresh(request: AnalyticsRefresh): Promise<ProviderAnalyticsSnapshot> {
    const indices: AnalyticsUtcHourIndexV1[] = [];
    request.signal.throwIfAborted();
    for (const root of await this.roots(request.signal)) {
      request.signal.throwIfAborted();
      const target = { provider: this.provider, homeHash: root.homeHash };
      const index = await this.store.update(target, current => this.scanRoot(root, current, request), request.signal);
      if (index) indices.push(index);
    }
    request.signal.throwIfAborted();
    const snapshot = await this.project(indices);
    request.signal.throwIfAborted();
    return snapshot;
  }

  protected abstract roots(signal: AbortSignal): Promise<readonly AnalyticsLogRoot[]>;
  protected abstract scanRoot(root: AnalyticsLogRoot, current: AnalyticsUtcHourIndexV1 | undefined,
    request: AnalyticsRefresh): Promise<AnalyticsUtcHourIndexV1 | undefined>;
  protected abstract project(indices: readonly AnalyticsUtcHourIndexV1[]): ProviderAnalyticsSnapshot | Promise<ProviderAnalyticsSnapshot>;
}

export interface AnalyticsLogRoot extends Pick<AnalyticsIndexTarget, 'homeHash'> {
  directory: string;
}

export abstract class HookActivityAnalyticsCollector implements UsageAnalyticsCollector {
  protected constructor(readonly provider: Provider) {}

  async refresh(request: AnalyticsRefresh): Promise<ProviderAnalyticsSnapshot> {
    request.signal.throwIfAborted();
    const activity = await this.readActivity(request.signal);
    request.signal.throwIfAborted();
    return {
      provider: this.provider,
      capabilities: {
        tokens: false, costs: false, sessions: true, projects: false, content: false, branches: false, quotaHistory: false,
      },
      activity,
    };
  }

  protected abstract readActivity(signal: AbortSignal): Promise<NonNullable<ProviderAnalyticsSnapshot['activity']>>;
}
