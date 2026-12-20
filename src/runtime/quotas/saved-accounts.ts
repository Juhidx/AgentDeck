import { AccountSummary, FileAccountProvider } from '../../shared/accounts';
import { AccountQuotaCardSnapshot, ClaudeQuotaSnapshot, CodexQuotaSnapshot, quotaReadErrorCode, QuotaSample } from '../../shared/quotas';
import { errorCode, hash, RuntimeError } from '../files';
import type { QuotaCredential, QuotaCredentialVault } from '../quota-credentials';
import { QuotaCollectionOptions, QuotaObservations } from './base';

export interface SavedQuotaReading {
  snapshot: CodexQuotaSnapshot | ClaudeQuotaSnapshot;
  source: AccountQuotaCardSnapshot['source'];
  hint?: string;
}

export type ReadQuotaCredential = () => Promise<QuotaCredential | undefined>;

export interface SavedQuotaReader {
  readonly provider: FileAccountProvider;
  readonly collectionOptions: Readonly<QuotaCollectionOptions>;
  historyProfile(): string;
  readSaved(accountId: string, credential: ReadQuotaCredential, force: boolean): Promise<SavedQuotaReading>;
}

export interface SavedQuotaRefresh {
  active: Promise<AccountQuotaCardSnapshot | undefined>;
  accounts: Promise<AccountQuotaCardSnapshot[]>;
}

export interface SavedAccountQuotaCollector {
  refreshSet(force: boolean): Promise<SavedQuotaRefresh>;
  collectAll(force: boolean): Promise<AccountQuotaCardSnapshot[]>;
  collect(accountId: string, force: boolean): Promise<AccountQuotaCardSnapshot>;
  readHistory(accountId: string): Promise<QuotaSample[]>;
}

const collectionConcurrency = 4;

export abstract class SavedAccountQuotaCollectorBase implements SavedAccountQuotaCollector {
  private cachedObservations: QuotaObservations | undefined;

  constructor(private readonly provider: AccountQuotaCardSnapshot['provider'], private readonly profileKey: () => string,
    private readonly liveSource: AccountQuotaCardSnapshot['source'], private readonly options: QuotaCollectionOptions = {}) {}

  protected get observations(): QuotaObservations {
    return this.cachedObservations ??= new QuotaObservations(this.options.home, this.options.clock);
  }

  abstract refreshSet(force: boolean): Promise<SavedQuotaRefresh>;
  abstract collect(accountId: string, force: boolean): Promise<AccountQuotaCardSnapshot>;

  async collectAll(force: boolean): Promise<AccountQuotaCardSnapshot[]> {
    return (await this.refreshSet(force)).accounts;
  }

  readHistory(accountId: string): Promise<QuotaSample[]> {
    return this.observations.readHistory(this.provider, this.profileKey(), accountId);
  }

  protected refreshAccounts(accounts: readonly AccountSummary[], profile: string, enabled: () => boolean,
    read: (account: AccountSummary) => Promise<AccountQuotaCardSnapshot>): SavedQuotaRefresh {
    if (!enabled()) return { active: Promise.resolve(undefined), accounts: Promise.resolve([]) };
    const activeAccount = accounts.find(account => account.isActive);
    const active = activeAccount ? read(activeAccount) : Promise.resolve(undefined);
    return {
      active,
      accounts: this.readAccountBatch(accounts, activeAccount, active, profile, enabled, read),
    };
  }

  private async readAccountBatch(accounts: readonly AccountSummary[], activeAccount: AccountSummary | undefined,
    active: SavedQuotaRefresh['active'], profile: string, enabled: () => boolean,
    read: (account: AccountSummary) => Promise<AccountQuotaCardSnapshot>): Promise<AccountQuotaCardSnapshot[]> {
    const remaining = accounts.filter(account => account !== activeAccount);
    // Reserve one slot for the active read while allowing it to resolve independently.
    const batchSize = activeAccount ? collectionConcurrency - 1 : collectionConcurrency;
    const cards = new Map<string, AccountQuotaCardSnapshot>();
    const readRemaining = async () => {
      for (let offset = 0; offset < remaining.length && enabled(); offset += batchSize) {
        const batch = await Promise.all(remaining.slice(offset, offset + batchSize).map(read));
        for (const card of batch) cards.set(card.accountId, card);
      }
    };
    const [activeCard] = await Promise.all([active, readRemaining()]);
    if (!enabled()) return [];
    if (activeCard) cards.set(activeCard.accountId, activeCard);
    const readings = accounts.flatMap(account => {
      const card = cards.get(account.accountId);
      return card ? [card] : [];
    });
    await this.recordAlerts(readings, profile);
    return readings;
  }

  protected async recordAlerts(cards: readonly AccountQuotaCardSnapshot[], profile: string): Promise<void> {
    const available = cards.flatMap(card => card.source === this.liveSource && card.status === 'available' &&
      card.observedAt && card.windows.some(window => window.resetsAt) ? [{ ...card, observedAt: card.observedAt }] : []);
    if (!available.length) return;
    const reportedActive = available.find(card => card.isActive);
    const activeId = reportedActive && await this.activeProfileAccount(reportedActive.accountId);
    await this.observations.scheduleSavedAlerts(available.map(card => ({
      provider: card.provider, observedAt: card.observedAt, windows: card.windows,
      accountId: card.accountId, accountLabel: card.accountLabel, mirrorsProfile: card.isActive && card.accountId === activeId,
    })), profile);
  }

  protected async activeProfileAccount(reportedId: string): Promise<string | undefined> { return reportedId; }
}

export class SavedAccountQuotas extends SavedAccountQuotaCollectorBase {
  constructor(
    private readonly vault: QuotaCredentialVault,
    private readonly reader: SavedQuotaReader,
    private readonly enabled = () => true,
  ) {
    super(reader.provider, () => reader.historyProfile(), 'oauth-api', reader.collectionOptions);
  }

  override async refreshSet(force: boolean): Promise<SavedQuotaRefresh> {
    const profile = this.reader.historyProfile();
    const { accounts } = await this.vault.list();
    return this.refreshAccounts(accounts, profile, this.enabled, account => this.read(account, profile, force));
  }

  override async collect(accountId: string, force: boolean): Promise<AccountQuotaCardSnapshot> {
    const profile = this.reader.historyProfile();
    const { accounts } = await this.vault.list();
    if (!this.enabled()) throw new RuntimeError('Quota collection is disabled.');
    const account = accounts.find(row => row.accountId === accountId);
    if (!account) throw new RuntimeError('No saved account matches that ID.');
    const card = await this.read(account, profile, force);
    if (this.enabled()) await this.recordAlerts([card], profile);
    return card;
  }

  protected override async activeProfileAccount(): Promise<string | undefined> {
    // Account switching can run while OAuth requests are in flight. Only the still-active account
    // can claim a matching deadline from the profile's rollout or status line.
    return (await this.vault.list().catch(() => undefined))?.activeAccountId;
  }

  private async read(account: AccountSummary, profile: string, force: boolean): Promise<AccountQuotaCardSnapshot> {
    const { accountId, label, isActive, planTier } = account;
    const { snapshot, source, hint } = await this.reader.readSaved(accountId, () => this.vault.readQuotaCredential(account), force)
      .catch((error: unknown): SavedQuotaReading => {
        const code = quotaReadErrorCode(errorCode(error));
        return {
          snapshot: { provider: this.reader.provider, status: 'unreadable', ...(code && { code }) },
          source: 'oauth-api',
          ...(!code && { hint: 'Check the saved credential or import the account again.' }),
        };
      });
    if (source === 'oauth-api' && snapshot.status === 'available') {
      await this.observations.recordHistory(snapshot, profile, accountId);
    }
    const code = snapshot.status === 'unreadable' ? quotaReadErrorCode(snapshot.code) : undefined;
    return {
      schemaVersion: 1, provider: snapshot.provider, accountId, accountLabel: label, isActive, profileHash: hash(profile),
      status: snapshot.status, source, windows: snapshot.status === 'available' ? snapshot.windows : [],
      ...(snapshot.status === 'available' && { observedAt: snapshot.observedAt, ...(snapshot.resetGrants && { resetGrants: snapshot.resetGrants }) }),
      ...(planTier && { planTier }), ...(hint && { hint }), ...(code && { code }),
    };
  }
}
