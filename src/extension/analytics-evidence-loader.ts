import type { UsageAnalyticsCoordinator } from '../runtime/analytics/coordinator';
import type { AnalyticsQuotaEvidence } from '../runtime/analytics/quota-evidence';
import { multiAccountProviders, type AccountSummary, type MultiAccountProvider } from '../shared/accounts';
import type { AnalyticsPreferences } from '../shared/analytics';
import type { ImplementedAnalyticsTab } from '../shared/analytics-rpc';
import type { Provider } from '../shared/providers';
import type { AnalyticsExtensionToWebview } from '../shared/rpc';

export interface AnalyticsEvidenceSession {
  readonly provider: Provider | 'compare';
  readonly tab: ImplementedAnalyticsTab;
  readonly ready: boolean;
  readonly reader: Pick<UsageAnalyticsCoordinator, 'snapshot'>;
  accountId: string;
  preferredAccountId: string;
  accounts: Record<MultiAccountProvider, AccountSummary[]>;
  preferencesLoaded?: boolean;
  preferences: AnalyticsPreferences;
  accountRead?: symbol;
  quotaRead?: symbol;
  weeklyRead?: symbol;
}

export interface AnalyticsEvidenceHost<TSession extends AnalyticsEvidenceSession = AnalyticsEvidenceSession> {
  isVisible(session: TSession): boolean;
  onAccountChanged?(): void;
  post(session: TSession, message: AnalyticsExtensionToWebview): void;
}

/**
 * Coordinates symbol-guarded account, quota history, and weekly value reads
 * for `AnalyticsPanel` while preventing stale responses from crossing scopes.
 */
export class AnalyticsEvidenceLoader<TSession extends AnalyticsEvidenceSession = AnalyticsEvidenceSession> {
  constructor(
    private readonly host: AnalyticsEvidenceHost<TSession>,
    private readonly readAccounts: (provider: MultiAccountProvider) => Promise<AccountSummary[]>,
    private readonly evidence: Pick<AnalyticsQuotaEvidence, 'historyFor' | 'weeklyFor'>,
  ) {}

  hasAccount(session: TSession, accountId: string): boolean {
    const provider = multiAccountProviders.find(candidate => candidate === session.provider);
    return accountId === 'all' || Boolean(provider && session.accounts[provider].some(account => account.accountId === accountId));
  }

  clearPendingReads(session: TSession): void {
    delete session.accountRead;
    delete session.quotaRead;
    delete session.weeklyRead;
  }

  loadAccounts(session: TSession): void {
    const provider = multiAccountProviders.find(candidate => candidate === session.provider);
    if (!provider || !session.ready || !this.host.isVisible(session)) return;
    const read = Symbol();
    session.accountRead = read;
    const current = () => session.accountRead === read && session.provider === provider && this.host.isVisible(session);
    void this.readAccounts(provider).then(accounts => {
      if (!current()) return;
      session.accounts[provider] = accounts;
      const { preferredAccountId } = session;
      const selected = this.hasAccount(session, preferredAccountId) ? preferredAccountId : 'all';
      if (session.accountId !== selected) this.host.onAccountChanged?.();
      session.accountId = selected;
      session.preferredAccountId = session.accountId;
      this.host.post(session, { type: 'analytics:accounts', provider, accounts, activeAccountId: session.accountId });
      this.loadQuotaHistory(session);
      this.loadWeeklyValue(session);
    }).catch(() => {
      if (!current()) return;
      session.preferredAccountId = session.accountId;
      const accounts = session.accounts[provider].map(row => ({ ...row, isActive: false, weeklyReadings: [] }));
      session.accounts[provider] = accounts;
      this.host.post(session, { type: 'analytics:accounts', provider, accounts, activeAccountId: session.accountId });
      this.host.post(session, {
        type: 'analytics:feedback',
        scope: 'accounts',
        level: 'warn',
        message: 'Saved accounts could not be loaded.',
      });
      this.loadQuotaHistory(session);
      this.loadWeeklyValue(session);
    });
  }

  loadQuotaHistory(session: TSession): void {
    const scope = this.evidenceScope(session);
    if (!scope) return;
    const read = Symbol();
    session.quotaRead = read;
    const publish = (outcome: Extract<AnalyticsExtensionToWebview, { type: 'analytics:quotaHistory' }>['outcome']) => {
      if (session.quotaRead === read && this.matchesScope(session, scope)) {
        this.host.post(session, { type: 'analytics:quotaHistory', ...scope, outcome });
      }
    };
    void this.evidence.historyFor(scope.provider, scope.accountId).then(
      samples => publish({ status: 'available', samples }),
      () => publish({ status: 'unreadable' }),
    );
  }

  loadComparison(session: TSession): void {
    const read = Symbol();
    session.weeklyRead = read;
    if (session.provider !== 'compare' || !session.preferencesLoaded || !session.preferences.showWeeklyEquivalentValue) return;
    for (const provider of multiAccountProviders) {
      const snapshot = session.reader.snapshot(provider);
      if (!snapshot?.capabilities.tokens) continue;
      const publish = (outcome: Extract<AnalyticsExtensionToWebview, { type: 'analytics:weeklyValue' }>['outcome']) => {
        if (session.weeklyRead !== read || session.provider !== 'compare' || !this.host.isVisible(session)) return;
        this.host.post(session, { type: 'analytics:comparisonWeek', provider, outcome });
      };
      void this.evidence.weeklyFor(snapshot, 'all').then(publish, () => publish({ status: 'unreadable' }));
    }
  }

  loadWeeklyValue(session: TSession): void {
    if (session.provider === 'compare') return;
    delete session.weeklyRead;
    const scope = this.evidenceScope(session);
    if (!scope || session.tab !== 'allTime' || !session.preferencesLoaded || !session.preferences.showWeeklyEquivalentValue) return;
    const snapshot = session.reader.snapshot(scope.provider);
    if (!snapshot?.capabilities.tokens) return;
    const read = Symbol();
    session.weeklyRead = read;
    const publish = (outcome: Extract<AnalyticsExtensionToWebview, { type: 'analytics:weeklyValue' }>['outcome']) => {
      if (session.weeklyRead === read && this.matchesScope(session, scope)) {
        this.host.post(session, { type: 'analytics:weeklyValue', ...scope, outcome });
      }
    };
    void this.evidence.weeklyFor(snapshot, scope.accountId).then(publish, () => publish({ status: 'unreadable' }));
  }

  private evidenceScope(session: TSession) {
    const provider = multiAccountProviders.find(candidate => candidate === session.provider);
    if (!provider || !session.ready || !this.host.isVisible(session) || session.accountId !== session.preferredAccountId) return;
    return { provider, accountId: session.accountId };
  }

  private matchesScope(session: TSession, scope: { provider: Provider; accountId: string }): boolean {
    return this.host.isVisible(session) && session.provider === scope.provider && session.accountId === scope.accountId &&
      session.preferredAccountId === scope.accountId;
  }
}
