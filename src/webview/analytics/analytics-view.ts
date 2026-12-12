import type { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import type { AnalyticsPreferences, ProviderAnalyticsSnapshot } from '../../shared/analytics.js';
import type { UsageFormat } from './usage-components.js';

export abstract class AnalyticsView {
  abstract readonly label: string;

  supports(snapshot: ProviderAnalyticsSnapshot): boolean {
    return snapshot.capabilities.tokens;
  }

  abstract render(timeline: AnalyticsTimeline, format: UsageFormat, update: () => void,
    snapshot: ProviderAnalyticsSnapshot, preferences: AnalyticsPreferences): HTMLElement[];

  reset(): void {}
}
