import type { IndexedAnalyticsProvider, ProviderAnalyticsSnapshot } from '../../shared/analytics';
import { json } from '../files';
import { antigravityHomes, claudeHome, codexHome } from '../paths';
import { QuotaHistory } from '../quota-history';
import { WeeklyValueService } from './weekly-value';

export class AnalyticsQuotaEvidence {
  private readonly weeklyValues: WeeklyValueService;

  constructor(private readonly history: Pick<QuotaHistory, 'read'> = new QuotaHistory(),
    antigravityRoots = antigravityHomes) {
    this.profiles = { codex: codexHome, claude: claudeHome, antigravity: () => json(antigravityRoots()) };
    this.weeklyValues = new WeeklyValueService({ history, profile: provider => this.profiles[provider]() });
  }

  private readonly profiles: Record<IndexedAnalyticsProvider, () => string>;

  profileFor(provider: IndexedAnalyticsProvider): string {
    return this.profiles[provider]();
  }

  async historyFor(provider: IndexedAnalyticsProvider, accountId: string) {
    return this.history.read(provider, this.profiles[provider](), accountId === 'all' ? undefined : accountId);
  }

  async weeklyFor(snapshot: ProviderAnalyticsSnapshot, accountId: string) {
    return this.weeklyValues.project({ snapshot, scope: { kind: 'home' } }, accountId === 'all' ? undefined : accountId);
  }
}
