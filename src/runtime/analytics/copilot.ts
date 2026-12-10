import type { ProviderAnalyticsSnapshot } from '../../shared/analytics';
import { agentDeckHome } from '../paths';
import { CopilotPremiumHistory } from '../quotas/copilot-history';
import { readStoredSessions } from '../session-store';
import type { AnalyticsRefresh, UsageAnalyticsCollector } from './collector';

export class CopilotAnalyticsCollector implements UsageAnalyticsCollector {
  readonly provider = 'copilot';

  constructor(
    private readonly home = agentDeckHome(),
    private readonly history: Pick<CopilotPremiumHistory, 'read'> = new CopilotPremiumHistory(home),
    private readonly readSessions = readStoredSessions,
  ) {}

  async refresh({ signal }: AnalyticsRefresh): Promise<ProviderAnalyticsSnapshot> {
    signal.throwIfAborted();
    const [series, { events }] = await Promise.all([this.history.read(), this.readSessions(this.home)]);
    signal.throwIfAborted();
    const sessions = new Set(events.filter(event => event.provider === this.provider).map(event => event.sessionId));
    return {
      provider: this.provider,
      capabilities: {
        tokens: false, costs: false, sessions: true, projects: false, content: false, branches: false, quotaHistory: true,
      },
      activity: { sessions: sessions.size },
      quotaHistory: { kind: 'copilot-premium', series },
    };
  }
}
