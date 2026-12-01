import { AccountSummary } from '../../shared/accounts';
import { AccountQuotaCardSnapshot, ClaudeQuotaSnapshot, CodexQuotaSnapshot } from '../../shared/quotas';
import { QuotaCredential } from '../accounts/credentials';
import { FileAccountVault } from '../accounts/vault';
import { hash, RuntimeError } from '../files';
import { QuotaHistory } from '../quota-history';

export interface SavedQuotaReading {
  snapshot: CodexQuotaSnapshot | ClaudeQuotaSnapshot;
  source: AccountQuotaCardSnapshot['source'];
  hint?: string;
}

export type ReadQuotaCredential = () => Promise<QuotaCredential | undefined>;

export interface SavedQuotaReader {
  readonly provider: AccountQuotaCardSnapshot['provider'];
  readSaved(accountId: string, credential: ReadQuotaCredential, force: boolean): Promise<SavedQuotaReading>;
}

const collectionConcurrency = 4;

export class SavedAccountQuotas {
  constructor(
    private readonly vault: Pick<FileAccountVault, 'list' | 'readQuotaCredential'>,
    private readonly reader: SavedQuotaReader,
    private readonly profile: string,
    private readonly history: QuotaHistory,
  ) {}

  async collectAll(force: boolean): Promise<AccountQuotaCardSnapshot[]> {
    const { accounts } = await this.vault.list();
    const cards: AccountQuotaCardSnapshot[] = [];
    for (let offset = 0; offset < accounts.length; offset += collectionConcurrency) {
      const batch = accounts.slice(offset, offset + collectionConcurrency);
      cards.push(...await Promise.all(batch.map(account => this.read(account, force))));
    }
    return cards;
  }

  async collect(accountId: string, force: boolean): Promise<AccountQuotaCardSnapshot> {
    const { accounts } = await this.vault.list();
    const account = accounts.find(row => row.accountId === accountId);
    if (!account) throw new RuntimeError('No saved account matches that ID.');
    return this.read(account, force);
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
