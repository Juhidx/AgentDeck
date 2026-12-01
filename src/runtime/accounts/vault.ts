import { createHmac, randomBytes } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { AccountSummary, MultiAccountProvider, ProviderAccountsState } from '../../shared/accounts';
import { RuntimeError, writeAtomically } from '../files';
import { CredentialFileSource, credentialFileLimit } from './credentials';
import { AccountIndexStore, accountLabel, maxSavedAccounts } from './index-store';
import { accountDirectory, readAccountFile, warnWindowsVaultLocation } from './private-files';

const keySize = 32;

export interface AccountVault {
  readonly provider: MultiAccountProvider;
  list(): Promise<ProviderAccountsState>;
  importCurrent(label?: string): Promise<AccountSummary>;
}

export class FileAccountVault implements AccountVault {
  readonly provider: CredentialFileSource['provider'];
  private readonly index: AccountIndexStore;

  constructor(
    private readonly source: CredentialFileSource,
    private readonly home: string,
    private readonly warn: (message: string) => void = () => undefined,
    private readonly clock = Date.now,
  ) {
    this.provider = source.provider;
    this.index = new AccountIndexStore(home, source.provider, warn, clock);
  }

  async list(): Promise<ProviderAccountsState> {
    const state = await this.index.list();
    if (!state.accounts.length) return state;
    const key = await readAccountFile(join(this.index.directory, 'identity.key'), keySize, true);
    const current = key?.length === keySize ? await this.source.capture(this.clock()).catch(() => undefined) : undefined;
    const accountId = key && current ? identityFor(key, current.identity) : undefined;
    const active = state.accounts.find(account => account.accountId === accountId);
    return {
      schemaVersion: state.schemaVersion, provider: state.provider, policy: state.policy,
      ...(state.lockUntil && { lockUntil: state.lockUntil }),
      ...(active && { activeAccountId: active.accountId }),
      accounts: state.accounts.map(account => account.accountId === active?.accountId && current ?
        { ...account, authState: current.authState, isActive: true } : { ...account, isActive: false }),
    };
  }

  async importCurrent(label?: string): Promise<AccountSummary> {
    const displayLabel = label === undefined ? undefined : accountLabel(label);
    return this.index.withWriteLock(async () => {
      const state = await this.index.loadForWrite();
      const credential = await this.source.capture(this.clock());
      await warnWindowsVaultLocation(this.home, this.warn);
      const key = await this.identityKey(state.accounts.length > 0);
      const accountId = identityFor(key, credential.identity);
      const existing = state.accounts.find(account => account.accountId === accountId);
      if (!existing && state.accounts.length >= maxSavedAccounts) throw new RuntimeError('The account vault is full.');
      const resolvedLabel = displayLabel ?? existing?.label ?? `${this.source.name} account ${state.accounts.length + 1}`;
      if (displayLabel && credential.content.includes(Buffer.from(JSON.stringify(displayLabel)))) {
        throw new RuntimeError('Use an account label that is separate from the credential file.');
      }
      const account: AccountSummary = {
        accountId, provider: this.provider, label: resolvedLabel, isActive: true, storageMode: 'vault-file',
        authState: credential.authState, resetGrantCount: existing?.resetGrantCount ?? 0,
        ...(credential.planTier && { planTier: credential.planTier }),
        ...(existing?.lastObservedAt && { lastObservedAt: existing.lastObservedAt }),
      };
      const accounts = state.accounts.map(row => row.accountId === accountId ? account : { ...row, isActive: false });
      if (!existing) accounts.push(account);
      await this.publish(accountId, credential.content, { ...state, activeAccountId: accountId, accounts });
      return account;
    });
  }

  private async identityKey(hasAccounts: boolean): Promise<Buffer> {
    const path = join(this.index.directory, 'identity.key');
    const key = await readAccountFile(path, keySize, true);
    if (key?.length === keySize) return key;
    if (key || hasAccounts) throw new RuntimeError('The account vault identity key is missing or damaged.');
    const created = randomBytes(keySize);
    await writeAtomically(path, created, { createOnly: true });
    return created;
  }

  private async publish(accountId: string, content: Buffer, state: ProviderAccountsState): Promise<void> {
    await accountDirectory(this.home, ['accounts', this.provider, 'secrets'], true);
    const path = join(this.index.directory, 'secrets', `${accountId}.json`);
    const previous = await readAccountFile(path, credentialFileLimit, true);
    const changed = !previous?.equals(content);
    if (changed) await writeAtomically(path, content);
    try {
      await this.index.save(state);
    } catch (error) {
      if (changed) {
        if (previous) await writeAtomically(path, previous);
        else await unlink(path);
      }
      throw error;
    }
  }
}

export class AntigravityAccountVault implements AccountVault {
  readonly provider = 'antigravity';
  private readonly index: AccountIndexStore;

  constructor(home: string, warn?: (message: string) => void) {
    this.index = new AccountIndexStore(home, this.provider, warn);
  }

  list(): Promise<ProviderAccountsState> {
    return this.index.list();
  }

  async importCurrent(): Promise<AccountSummary> {
    throw new RuntimeError('Antigravity accounts are managed by its local hub. Use Antigravity to sign in.');
  }
}

function identityFor(key: Buffer, identity: string): string {
  return `acct_${createHmac('sha256', key).update(identity).digest('hex').slice(0, 32)}`;
}
