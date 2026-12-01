import { createHmac, randomBytes } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { AccountSummary, AccountSwitchResult, MultiAccountProvider, ProviderAccountsState } from '../../shared/accounts';
import { RuntimeError, writeAtomically } from '../files';
import { CapturedCredential, CredentialFileSource, credentialFileLimit } from './credentials';
import { AccountIndexStore, accountLabel, maxSavedAccounts } from './index-store';
import { accountDirectory, readAccountFile, warnWindowsVaultLocation } from './private-files';
import { CredentialSwitch } from './switch';

const keySize = 32;

export interface AccountVault {
  readonly provider: MultiAccountProvider;
  list(): Promise<ProviderAccountsState>;
  importCurrent(label?: string): Promise<AccountSummary>;
  switchTo(accountId: string): Promise<AccountSwitchResult>;
}

export class FileAccountVault implements AccountVault {
  readonly provider: CredentialFileSource['provider'];
  private readonly index: AccountIndexStore;
  private readonly switching: CredentialSwitch;

  constructor(
    private readonly source: CredentialFileSource,
    private readonly home: string,
    private readonly warn: (message: string) => void = () => undefined,
    private readonly clock = Date.now,
  ) {
    this.provider = source.provider;
    this.index = new AccountIndexStore(home, source.provider, warn, clock);
    this.switching = new CredentialSwitch(home, source.provider, this.index.directory, warn, clock);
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
      await this.switching.requireSettled();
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
      await this.publish(accountId, credential.content, withActiveAccount(state, account));
      return account;
    });
  }

  async switchTo(accountId: string): Promise<AccountSwitchResult> {
    return this.index.withWriteLock(async () => {
      let state = await this.index.loadForWrite();
      const selected = this.savedAccount(state, accountId);
      const path = await this.source.switchPath();
      const key = await this.identityKey(true);
      await accountDirectory(this.home, ['accounts', this.provider, 'secrets']);
      const target = await readAccountFile(this.secretPath(accountId), credentialFileLimit, true);
      if (!target) throw new RuntimeError('The selected account has no saved credential.');
      const credential = this.checkIdentity(key, selected, target);
      await this.switching.recover(path, async (pendingId, bytes) => {
        const pending = this.savedAccount(state, pendingId);
        const recovered = withActiveAccount(state, activeSummary(pending, this.checkIdentity(key, pending, bytes)));
        await this.index.save(recovered);
        state = recovered;
      });

      const current = await this.switching.current(path);
      const currentTarget = this.identifyCurrentTarget(key, selected, current);
      if (currentTarget) {
        const account = activeSummary(selected, currentTarget);
        if (state.activeAccountId !== accountId || selected.authState !== account.authState) {
          await this.index.save(withActiveAccount(state, account));
        }
        return { account, changed: false };
      }

      await warnWindowsVaultLocation(this.home, this.warn);
      const account = activeSummary(selected, credential);
      const backupId = await this.switching.swap(path, accountId, current, target, () => this.index.save(withActiveAccount(state, account)));
      return { account, changed: true, ...(backupId && { backupId }) };
    });
  }

  private savedAccount(state: ProviderAccountsState, accountId: string): AccountSummary {
    const saved = state.accounts.find(account => account.accountId === accountId);
    if (!saved) throw new RuntimeError('No saved account matches that ID.');
    return saved;
  }

  private checkIdentity(key: Buffer, account: AccountSummary, content: Buffer): CapturedCredential {
    const credential = this.source.inspect(content, this.clock());
    if (identityFor(key, credential.identity) !== account.accountId) {
      throw new RuntimeError('The saved credential does not match the selected account.');
    }
    return credential;
  }

  private identifyCurrentTarget(key: Buffer, account: AccountSummary, current: Buffer | undefined): CapturedCredential | undefined {
    if (!current) return;
    try {
      return this.checkIdentity(key, account, current);
    } catch (error) {
      if (!(error instanceof RuntimeError)) throw error;
    }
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
    const path = this.secretPath(accountId);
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

  private secretPath(accountId: string): string {
    return join(this.index.directory, 'secrets', `${accountId}.json`);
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

  async switchTo(): Promise<AccountSwitchResult> {
    throw new RuntimeError('Antigravity accounts are managed by its local hub. Use Antigravity to switch accounts.');
  }
}

function withActiveAccount(state: ProviderAccountsState, account: AccountSummary): ProviderAccountsState {
  const accounts = state.accounts.map(row => row.accountId === account.accountId ? account : { ...row, isActive: false });
  if (!state.accounts.some(row => row.accountId === account.accountId)) accounts.push(account);
  return { ...state, activeAccountId: account.accountId, accounts };
}

function activeSummary(saved: AccountSummary, credential: CapturedCredential): AccountSummary {
  return { ...saved, isActive: true, authState: credential.authState, ...(credential.planTier && { planTier: credential.planTier }) };
}

function identityFor(key: Buffer, identity: string): string {
  return `acct_${createHmac('sha256', key).update(identity).digest('hex').slice(0, 32)}`;
}
