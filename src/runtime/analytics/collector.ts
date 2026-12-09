import type { IndexingProgress, ProviderAnalyticsSnapshot } from '../../shared/analytics';
import type { Provider } from '../../shared/providers';

export interface AnalyticsRefresh {
  signal: AbortSignal;
  reportProgress(progress: IndexingProgress): void;
}

export interface UsageAnalyticsCollector {
  readonly provider: Provider;
  refresh(request: AnalyticsRefresh): Promise<ProviderAnalyticsSnapshot>;
}
