import { AccountSummary, FileAccountProvider } from '../../shared/accounts';
import { AccountQuotaCardSnapshot, ClaudeQuotaSnapshot, CodexQuotaSnapshot, QuotaSample } from '../../shared/quotas';
import { hash, RuntimeError } from '../files';
import { QuotaCredential, SavedAccountCredentialProvider } from '../quota-credentials';
import { QuotaObservations } from './base';

export interface SavedQuotaReading {
  snapshot: CodexQuotaSnapshot | ClaudeQuotaSnapshot;
  source: AccountQuotaCardSnapshot['source'];
  hint?: string;
}

export type ReadQuotaCredential = () => Promise<QuotaCredential | undefined>;

export interface SavedQuotaReader {
  readonly provider: FileAccountProvider;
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
  protected readonly observations: QuotaObservations;

  constructor(private readonly provider: AccountQuotaCardSnapshot['provider'], private readonly profileKey: () => string,
    private readonly liveSource: AccountQuotaCardSnapshot['source'], home?: string, clock?: () => number) {
    this.observations = new QuotaObservations(home, clock);
  }

  abstract refreshSet(force: boolean): Promise<SavedQuotaRefresh>;
  abstract collect(accountId: string, force: boolean): Promise<AccountQuotaCardSnapshot>;

  async collectAll(force: boolean): Promise<AccountQuotaCardSnapshot[]> {
    return (await this.refreshSet(force)).accounts;
  }

  readHistory(accountId: string): Promise<QuotaSample[]> {
    return this.observations.readHistory(this.provider, this.profileKey(), accountId);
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
    private readonly vault: SavedAccountCredentialProvider,
    private readonly reader: SavedQuotaReader,
    private readonly profile: string,
    home?: string,
    clock?: () => number,
  ) {
    super(reader.provider, () => profile, 'oauth-api', home, clock);
  }

  override async refreshSet(force: boolean): Promise<SavedQuotaRefresh> {
    const { accounts } = await this.vault.list();
    const activeAccount = accounts.find(account => account.isActive);
    const active = activeAccount ? this.read(activeAccount, force) : Promise.resolve(undefined);
    return { active, accounts: this.readAccounts(accounts, active, force) };
  }

  override async collect(accountId: string, force: boolean): Promise<AccountQuotaCardSnapshot> {
    const { accounts } = await this.vault.list();
    const account = accounts.find(row => row.accountId === accountId);
    if (!account) throw new RuntimeError('No saved account matches that ID.');
    const card = await this.read(account, force);
    await this.recordAlerts([card], this.profile);
    return card;
  }

  private async readAccounts(accounts: AccountSummary[], active: SavedQuotaRefresh['active'], force: boolean): Promise<AccountQuotaCardSnapshot[]> {
    const inactive = accounts.filter(account => !account.isActive);
    const batchSize = accounts.length === inactive.length ? collectionConcurrency : collectionConcurrency - 1;
    const cards = new Map<string, AccountQuotaCardSnapshot>();
    for (let offset = 0; offset < inactive.length; offset += batchSize) {
      const batch = inactive.slice(offset, offset + batchSize);
      for (const card of await Promise.all(batch.map(account => this.read(account, force)))) cards.set(card.accountId, card);
    }
    const activeCard = await active;
    if (activeCard) cards.set(activeCard.accountId, activeCard);
    const readings = accounts.flatMap(account => {
      const card = cards.get(account.accountId);
      return card ? [card] : [];
    });
    await this.recordAlerts(readings, this.profile);
    return readings;
  }

  protected override async activeProfileAccount(): Promise<string | undefined> {
    // Account switching can run while OAuth requests are in flight. Only the still-active account
    // can claim a matching deadline from the profile's rollout or status line.
    return (await this.vault.list().catch(() => undefined))?.activeAccountId;
  }

  private async read(account: AccountSummary, force: boolean): Promise<AccountQuotaCardSnapshot> {
    const { accountId, label, isActive, planTier } = account;
    const { snapshot, source, hint } = await this.reader.readSaved(accountId, () => this.vault.readQuotaCredential(account), force)
      .catch((): SavedQuotaReading => ({
        snapshot: { provider: this.reader.provider, status: 'unreadable' },
        source: 'oauth-api', hint: 'Check the saved credential or import the account again.',
      }));
    if (source === 'oauth-api' && snapshot.status === 'available') {
      await this.observations.recordHistory(snapshot, this.profile, accountId);
    }
    return {
      schemaVersion: 1, provider: snapshot.provider, accountId, accountLabel: label, isActive, profileHash: hash(this.profile),
      status: snapshot.status, source, windows: snapshot.status === 'available' ? snapshot.windows : [],
      ...(snapshot.status === 'available' && { observedAt: snapshot.observedAt, ...(snapshot.resetGrants && { resetGrants: snapshot.resetGrants }) }),
      ...(planTier && { planTier }), ...(hint && { hint }),
    };
  }
}
