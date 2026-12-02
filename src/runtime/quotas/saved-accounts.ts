import { AccountSummary, FileAccountProvider } from '../../shared/accounts';
import { AccountQuotaCardSnapshot, ClaudeQuotaSnapshot, CodexQuotaSnapshot, QuotaSample } from '../../shared/quotas';
import { QuotaCredential } from '../accounts/credentials';
import { FileAccountVault } from '../accounts/vault';
import { hash, RuntimeError } from '../files';
import { agentDeckHome } from '../paths';
import { QuotaHistory } from '../quota-history';
import { checkLowQuotaReadings } from '../quota-low';
import { startQuotaResetWatcher } from '../quota-reset-watcher';
import { rememberQuotaResetReadings } from '../quota-resets';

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

export class SavedAccountQuotas implements SavedAccountQuotaCollector {
  constructor(
    private readonly vault: Pick<FileAccountVault, 'list' | 'readQuotaCredential'>,
    private readonly reader: SavedQuotaReader,
    private readonly profile: string,
    private readonly history: QuotaHistory,
    private readonly home = agentDeckHome(),
    private readonly clock = Date.now,
  ) {}

  async collectAll(force: boolean): Promise<AccountQuotaCardSnapshot[]> {
    return (await this.refreshSet(force)).accounts;
  }

  async refreshSet(force: boolean): Promise<SavedQuotaRefresh> {
    const { accounts } = await this.vault.list();
    const activeAccount = accounts.find(account => account.isActive);
    const active = activeAccount ? this.read(activeAccount, force) : Promise.resolve(undefined);
    return { active, accounts: this.readAccounts(accounts, active, force) };
  }

  async collect(accountId: string, force: boolean): Promise<AccountQuotaCardSnapshot> {
    const { accounts } = await this.vault.list();
    const account = accounts.find(row => row.accountId === accountId);
    if (!account) throw new RuntimeError('No saved account matches that ID.');
    const card = await this.read(account, force);
    await this.recordQuotaAlerts([card]);
    return card;
  }

  async readHistory(accountId: string): Promise<QuotaSample[]> {
    return this.history.read(this.reader.provider, this.profile, accountId).catch(() => []);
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
    await this.recordQuotaAlerts(readings);
    return readings;
  }

  private async recordQuotaAlerts(cards: readonly AccountQuotaCardSnapshot[]): Promise<void> {
    const available = cards.filter(card => card.source === 'oauth-api' && card.status === 'available' &&
      card.observedAt !== undefined && card.windows.some(window => window.resetsAt));
    if (!available.length) return;
    // Account switching can run while OAuth requests are in flight. Only the still-active account
    // can claim a matching deadline from the profile's rollout or status line.
    const activeId = available.some(card => card.isActive)
      ? (await this.vault.list().catch(() => undefined))?.activeAccountId : undefined;
    const readings = available.flatMap(card => card.observedAt ? [{
      provider: card.provider, observedAt: card.observedAt, windows: card.windows,
      accountId: card.accountId, accountLabel: card.accountLabel, mirrorsProfile: card.isActive && card.accountId === activeId,
    }] : []);
    const now = this.clock();
    await Promise.all([
      rememberQuotaResetReadings(readings, this.profile, this.home, now).catch(() => undefined),
      checkLowQuotaReadings(readings, this.profile, this.home, now).catch(() => undefined),
    ]);
    await startQuotaResetWatcher(this.home).catch(() => undefined);
  }

  private async read(account: AccountSummary, force: boolean): Promise<AccountQuotaCardSnapshot> {
    const { accountId, label, isActive, planTier } = account;
    const { snapshot, source, hint } = await this.reader.readSaved(accountId, () => this.vault.readQuotaCredential(account), force)
      .catch((): SavedQuotaReading => ({
        snapshot: { provider: this.reader.provider, status: 'unreadable' },
        source: 'oauth-api', hint: 'Check the saved credential or import the account again.',
      }));
    if (source === 'oauth-api' && snapshot.status === 'available') {
      await this.history.record(snapshot, this.profile, accountId).catch(() => undefined);
    }
    return {
      schemaVersion: 1, provider: snapshot.provider, accountId, accountLabel: label, isActive, profileHash: hash(this.profile),
      status: snapshot.status, source, windows: snapshot.status === 'available' ? snapshot.windows : [],
      ...(snapshot.status === 'available' && { observedAt: snapshot.observedAt, ...(snapshot.resetGrants && { resetGrants: snapshot.resetGrants }) }),
      ...(planTier && { planTier }), ...(hint && { hint }),
    };
  }
}
