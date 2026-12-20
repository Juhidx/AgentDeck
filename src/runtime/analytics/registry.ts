import type { Provider } from '../../shared/providers';
import { AntigravityAnalyticsCollector } from './antigravity';
import type { UsageAnalyticsCollector } from './collector';
import { ClaudeAnalyticsCollector } from './claude';
import { CodexAnalyticsCollector } from './codex';
import { CopilotAnalyticsCollector } from './copilot';
import { StoredHookActivityCollector } from './hook-activity';
import { AnalyticsIndexStore } from './index-store';
import { PricingCatalog } from './pricing';
import { AnalyticsStateStore } from './state';
import { AnalyticsWorkerClient } from './worker-client';

export class AnalyticsRuntimeContext {
  readonly state: AnalyticsStateStore;
  readonly store: AnalyticsIndexStore;
  readonly worker: AnalyticsWorkerClient;
  readonly pricing: PricingCatalog;

  constructor(options?: {
    state?: AnalyticsStateStore;
    store?: AnalyticsIndexStore;
    worker?: AnalyticsWorkerClient;
    pricing?: PricingCatalog;
  }) {
    this.state = options?.state ?? new AnalyticsStateStore();
    this.store = options?.store ?? new AnalyticsIndexStore();
    this.worker = options?.worker ?? new AnalyticsWorkerClient();
    this.pricing = options?.pricing ?? new PricingCatalog();
  }

  pricingFor(overridesJson: string): PricingCatalog {
    this.pricing.updateOverrides(overridesJson);
    return this.pricing;
  }

  dispose(): void {
    this.worker.dispose();
  }
}

export class UsageAnalyticsRegistry {
  private readonly collectors = new Map<Provider, UsageAnalyticsCollector>();

  constructor(
    collectors: Iterable<UsageAnalyticsCollector> = [],
    private readonly context?: AnalyticsRuntimeContext,
  ) {
    for (const collector of collectors) {
      if (this.collectors.has(collector.provider)) throw new Error('Duplicate analytics collector.');
      this.collectors.set(collector.provider, collector);
    }
  }

  get(provider: Provider): UsageAnalyticsCollector | undefined {
    return this.collectors.get(provider);
  }

  dispose(): void {
    for (const collector of this.collectors.values()) collector.dispose?.();
    this.context?.dispose();
  }
}

export function createUsageAnalyticsRegistry(antigravityHomes?: () => readonly string[]): UsageAnalyticsRegistry {
  const context = new AnalyticsRuntimeContext();
  const shared = {
    state: context.state,
    store: context.store,
    worker: context.worker,
    createPricing: (overrides: string) => context.pricingFor(overrides),
  };
  return new UsageAnalyticsRegistry([
    new AntigravityAnalyticsCollector({ ...shared, ...(antigravityHomes && { homes: antigravityHomes }) }),
    new ClaudeAnalyticsCollector(shared),
    new CodexAnalyticsCollector(shared),
    new CopilotAnalyticsCollector(),
    new StoredHookActivityCollector('cursor'),
    new StoredHookActivityCollector('kimi'),
  ], context);
}
