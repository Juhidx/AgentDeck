import type { Provider } from '../../shared/providers';
import { AntigravityAnalyticsCollector } from './antigravity';
import type { UsageAnalyticsCollector } from './collector';
import { ClaudeAnalyticsCollector } from './claude';
import { CodexAnalyticsCollector } from './codex';
import { CopilotAnalyticsCollector } from './copilot';
import { StoredHookActivityCollector } from './hook-activity';

export class UsageAnalyticsRegistry {
  private readonly collectors = new Map<Provider, UsageAnalyticsCollector>();

  constructor(collectors: Iterable<UsageAnalyticsCollector> = []) {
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
  }
}

export function createUsageAnalyticsRegistry(antigravityHomes?: () => readonly string[]): UsageAnalyticsRegistry {
  return new UsageAnalyticsRegistry([
    new AntigravityAnalyticsCollector(antigravityHomes ? { homes: antigravityHomes } : {}),
    new ClaudeAnalyticsCollector(), new CodexAnalyticsCollector(), new CopilotAnalyticsCollector(),
    new StoredHookActivityCollector('cursor'), new StoredHookActivityCollector('kimi'),
  ]);
}
