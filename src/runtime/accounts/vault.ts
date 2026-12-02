import { unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  AccountBackupSummary, AccountRestoreResult, AccountSummary, AccountSwitchResult, AutoSwitchSettings, DesktopRestartMode,
  MultiAccountProvider, ProviderAccountsState,
} from '../../shared/accounts';
import { AccountQuotaCardSnapshot } from '../../shared/quotas';
import { hash, RuntimeError, writeAtomically } from '../files';
import { chooseAutoSwitchAccount, readAutoSwitchSettings } from './auto-switch-policy';
import { CredentialBackupStore } from './backup-store';
import { CapturedCredential, CredentialFileSource, QuotaCredential, credentialFileLimit } from './credentials';
import { AccountIndexStore, accountLabel, identityFor, isSavedAccountId, maxSavedAccounts } from './index-store';
import { accountDirectory, readAccountFile, warnWindowsVaultLocation } from './private-files';
import { CredentialSwitch } from './switch';

const maxDateMs = 8.64e15;

interface SwitchDestination {
  path: string;
  before: Buffer | undefined;
  lockUntil: string | undefined;
  beforePublish?: () => void;
}

interface QuotaSwitchResult extends AccountSwitchResult {
  fromAccountLabel: string;
  occurredAt: string;
}

export interface SavedAccountImport {
  content: Buffer;
  label?: string;
}

export interface AccountVault {
  readonly provider: MultiAccountProvider;
  list(): Promise<ProviderAccountsState>;
  importCurrent(label?: string): Promise<AccountSummary>;
  switchTo(accountId: string): Promise<AccountSwitchResult>;
  listBackups(): Promise<AccountBackupSummary[]>;
  backupCurrent(): Promise<AccountBackupSummary>;
  restoreBackup(backupId: string): Promise<AccountRestoreResult>;
}

export class FileAccountVault implements AccountVault {
  readonly provider: CredentialFileSource['provider'];
  private readonly index: AccountIndexStore;
  private readonly switching: CredentialSwitch;
  private readonly backups: CredentialBackupStore;

  constructor(
    private readonly source: CredentialFileSource,
    private readonly home: string,
    private readonly warn: (message: string) => void = () => undefined,
    private readonly clock = Date.now,
    private readonly allowTokenRefresh = () => true,
  ) {
    this.provider = source.provider;
    this.index = new AccountIndexStore(home, source.provider, warn, clock);
    this.backups = new CredentialBackupStore(home, source.provider, warn, clock);
    this.switching = new CredentialSwitch(this.index.directory, this.backups, warn);
  }

  async list(): Promise<ProviderAccountsState> {
    const state = await this.index.list();
    if (!state.accounts.length) return state;
    const key = await this.index.readIdentityKey();
    const current = key ? await this.source.capture(this.clock()).catch(() => undefined) : undefined;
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

  async readQuotaCredential(account: AccountSummary): Promise<QuotaCredential | undefined> {
    if (account.provider !== this.provider || !isSavedAccountId(account.accountId) || account.storageMode !== 'vault-file') return;
    const key = await this.index.identityKey(true);
    const current = account.isActive ? await this.source.capture(this.clock()).catch(() => undefined) : undefined;
    const active = current && identityFor(key, current.identity) === account.accountId;
    let credential = active ? current : await this.readSavedCredential(key, account);
    if (!account.isActive && credential && this.source.tokenRefresh?.candidate(credential.content, this.clock()) &&
        this.allowTokenRefresh() && (await this.index.list()).policy.codexBackgroundTokenRefresh) {
      credential = await this.refreshSavedCredential(account.accountId).catch(() => undefined) ?? credential;
    }
    if (!credential) return;
    const { accessToken, workspaceId, authState } = credential;
    return { accessToken, authState, ...(workspaceId && { workspaceId }) };
  }

  async importCurrent(label?: string): Promise<AccountSummary> {
    const displayLabel = label === undefined ? undefined : accountLabel(label);
    return this.index.withWriteLock(async () => {
      const state = await this.index.loadForWrite();
      await this.switching.requireSettled();
      const credential = await this.source.capture(this.clock());
      await warnWindowsVaultLocation(this.home, this.warn);
      const key = await this.index.identityKey(state.accounts.length > 0);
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
      const updated = withActiveAccount(state, account, switchLock(state, this.clock()));
      await this.publish([{ accountId, content: credential.content }], updated);
      return account;
    });
  }

  async importSavedCredentials(entries: readonly SavedAccountImport[]): Promise<{ accounts: AccountSummary[]; skippedDuplicates: number }> {
    if (!entries.length) return { accounts: [], skippedDuplicates: 0 };
    return this.index.withWriteLock(async () => {
      const state = await this.index.loadForWrite();
      await this.switching.requireSettled();
      const now = this.clock();
      const key = await this.index.identityKey(state.accounts.length > 0);
      const current = await this.source.capture(now).catch(() => undefined);
      const currentId = current ? identityFor(key, current.identity) : undefined;
      const known = new Set(state.accounts.map(account => account.accountId));
      const accounts: AccountSummary[] = [];
      const credentials: { accountId: string; content: Buffer }[] = [];
      let skippedDuplicates = 0;
      for (const entry of entries) {
        const parsed = this.source.inspect(entry.content, now);
        const accountId = identityFor(key, parsed.identity);
        if (known.has(accountId)) {
          skippedDuplicates++;
          continue;
        }
        if (known.size >= maxSavedAccounts) throw new RuntimeError('The import would exceed the account vault limit.');
        const active = accountId === currentId ? current : undefined;
        const credential = active ?? parsed;
        const label = entry.label ?? `${this.source.name} account ${known.size + 1}`;
        accounts.push({
          accountId, provider: this.provider, label: accountLabel(label), isActive: !!active, storageMode: 'vault-file',
          authState: credential.authState, resetGrantCount: 0, ...(credential.planTier && { planTier: credential.planTier }),
        });
        credentials.push({ accountId, content: credential.content });
        known.add(accountId);
      }
      if (accounts.length) {
        await warnWindowsVaultLocation(this.home, this.warn);
        const extended = { ...state, accounts: [...state.accounts, ...accounts] };
        const active = accounts.find(account => account.isActive);
        await this.publish(credentials, active ? withActiveAccount(extended, active) : extended);
      }
      return { accounts, skippedDuplicates };
    });
  }

  async switchTo(accountId: string): Promise<AccountSwitchResult> {
    return this.index.withWriteLock(async () => {
      let state = await this.index.loadForWrite();
      const selected = this.savedAccount(state, accountId);
      const path = await this.source.switchPath();
      const key = await this.index.identityKey(true);
      const credential = await this.readSavedCredential(key, selected);
      if (!credential) throw new RuntimeError('The selected account has no saved credential.');
      state = await this.recover(path, state, key);

      const current = await this.switching.current(path);
      const currentTarget = this.identifyCurrentTarget(key, selected, current);
      if (currentTarget) {
        const account = activeSummary(selected, currentTarget);
        if (state.activeAccountId !== accountId || selected.authState !== account.authState || selected.planTier !== account.planTier) {
          await this.index.save(withActiveAccount(state, account));
        }
        return { account, changed: false };
      }

      return this.replaceActive(state, key, selected, credential, { path, before: current, lockUntil: switchLock(state, this.clock()) });
    });
  }

  async updateAutoSwitchSettings(input: AutoSwitchSettings): Promise<void> {
    const settings = readAutoSwitchSettings(input);
    if (!settings) throw new RuntimeError('Enter valid thresholds and a nonnegative lock duration.');
    if (this.provider !== 'codex' && (settings.codexDesktopRestart !== undefined || settings.codexBackgroundTokenRefresh !== undefined)) {
      throw new RuntimeError('Desktop restart settings and background token refresh are available for Codex.');
    }
    await this.index.withWriteLock(async () => {
      await this.switching.requireSettled();
      const state = await this.index.loadForWrite();
      const { fiveHourRemainingThreshold, ...rest } = settings;
      const policy = { ...state.policy, ...rest };
      if (fiveHourRemainingThreshold === null) delete policy.fiveHourRemainingThreshold;
      else policy.fiveHourRemainingThreshold = fiveHourRemainingThreshold;
      await this.index.save({ ...state, policy });
    });
  }

  async desktopRestartMode(): Promise<DesktopRestartMode> {
    if (this.provider !== 'codex') return 'off';
    return (await this.index.list()).policy.codexDesktopRestart ?? 'manual';
  }

  async setAutoSwitchLock(locked: boolean): Promise<void> {
    await this.index.withWriteLock(async () => {
      await this.switching.requireSettled();
      const state = await this.index.loadForWrite();
      const lockUntil = locked ? lockDeadline(state.policy.lockDurationMinutes, this.clock()) : undefined;
      const { lockUntil: previous, ...unlocked } = state;
      await this.index.save({ ...unlocked, ...(lockUntil && { lockUntil }) });
    });
  }

  async switchForQuota(cards: readonly AccountQuotaCardSnapshot[], allowed: () => boolean): Promise<QuotaSwitchResult | undefined> {
    if (cards.length < 2 || !allowed() || !(await this.index.list()).policy.enabled) return;
    return this.index.withWriteLock(async () => {
      const state = await this.index.loadForWrite();
      const now = this.clock();
      if (!state.policy.enabled || isLocked(state, now) || !allowed()) return;
      const path = await this.source.switchPath();
      const profile = hash(dirname(path));
      const scoped = cards.filter(card => card.provider === this.provider && card.profileHash === profile);
      const observedActive = scoped.find(card => card.isActive);
      if (!observedActive) return;
      const savedIds = new Set(state.accounts.map(account => account.accountId));
      const eligible = scoped.filter(card => savedIds.has(card.accountId));
      const targetId = chooseAutoSwitchAccount(eligible, observedActive.accountId, state.policy, now);
      if (!targetId) return;
      await this.switching.requireSettled();
      const current = await this.switching.current(path);
      const key = await this.index.identityKey(true);
      const active = this.savedAccount(state, observedActive.accountId);
      if (!current || this.identifyCurrentTarget(key, active, current)?.authState !== 'ok') return;
      const target = this.savedAccount(state, targetId);
      const credential = await this.readSavedCredential(key, target);
      if (credential?.authState !== 'ok' || !allowed()) return;
      const result = await this.replaceActive(state, key, target, credential, {
        path, before: current, lockUntil: switchLock(state, this.clock()),
        beforePublish: () => {
          if (!allowed() || chooseAutoSwitchAccount(eligible, active.accountId, state.policy, this.clock()) !== targetId) {
            throw new RuntimeError('The automatic switch was canceled because its conditions changed.');
          }
        },
      });
      return { ...result, fromAccountLabel: active.label, occurredAt: new Date(this.clock()).toISOString() };
    });
  }

  private async replaceActive(state: ProviderAccountsState, key: Buffer, selected: AccountSummary, credential: CapturedCredential,
    destination: SwitchDestination): Promise<AccountSwitchResult> {
    await warnWindowsVaultLocation(this.home, this.warn);
    await this.checkpointOutgoing(state, key, destination.path, destination.before);
    const account = activeSummary(selected, credential);
    const backupId = await this.switching.swap({
      ...destination, accountId: account.accountId, target: credential.content,
      commit: () => this.index.save(withActiveAccount(state, account, destination.lockUntil)),
    });
    return { account, changed: true, ...(backupId && { backupId }) };
  }

  listBackups(): Promise<AccountBackupSummary[]> {
    return this.backups.list();
  }

  async backupCurrent(): Promise<AccountBackupSummary> {
    return this.index.withWriteLock(async () => {
      await this.switching.requireSettled();
      const path = await this.source.switchPath();
      const current = await this.switching.current(path);
      if (!current) throw new RuntimeError('No provider credential file is available to back up.');
      this.source.inspectBackup(current, this.clock());
      await warnWindowsVaultLocation(this.home, this.warn);
      const backup = await this.backups.create(current);
      await this.backups.retain([backup.backupId]);
      return backup;
    });
  }

  async restoreBackup(backupId: string): Promise<AccountRestoreResult> {
    return this.index.withWriteLock(async () => {
      const target = await this.backups.read(backupId);
      const credential = this.source.inspectBackup(target, this.clock());
      const path = await this.source.switchPath();
      let state = await this.index.loadForWrite();
      const key = state.accounts.length ? await this.index.identityKey(true) : undefined;
      state = await this.recover(path, state, key);
      const identity = credential && key ? identityFor(key, credential.identity) : undefined;
      const saved = state.accounts.find(row => row.accountId === identity);
      const account = saved && credential ? activeSummary(saved, credential) : undefined;
      const current = await this.switching.current(path);
      if (current?.equals(target)) {
        if (state.activeAccountId !== account?.accountId || saved?.authState !== account?.authState ||
            saved?.planTier !== account?.planTier) await this.index.save(withActiveAccount(state, account));
        return { backupId, changed: false, ...(account && { account }) };
      }

      await warnWindowsVaultLocation(this.home, this.warn);
      if (key) await this.checkpointOutgoing(state, key, path, current);
      const lockUntil = switchLock(state, this.clock());
      const previousBackupId = await this.switching.swap({
        path, accountId: account?.accountId ?? null, before: current, target, sourceBackupId: backupId, lockUntil,
        commit: () => this.index.save(withActiveAccount(state, account, lockUntil)),
      });
      return { backupId, changed: true, ...(previousBackupId && { previousBackupId }), ...(account && { account }) };
    });
  }

  private async recover(path: string, state: ProviderAccountsState, key: Buffer | undefined): Promise<ProviderAccountsState> {
    await this.switching.recover(path, async (id, current, lockUntil) => {
      let account: AccountSummary | undefined;
      if (id === null) {
        this.source.inspectBackup(current, this.clock());
      } else {
        const saved = this.savedAccount(state, id);
        if (!key) throw new RuntimeError('The account vault identity key is missing or damaged.');
        account = activeSummary(saved, this.checkIdentity(key, saved, current));
      }
      const updated = withActiveAccount(state, account, lockUntil);
      await this.index.save(updated);
      state = updated;
    });
    return state;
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

  private async readSavedCredential(key: Buffer, account: AccountSummary): Promise<CapturedCredential | undefined> {
    await accountDirectory(this.home, ['accounts', this.provider, 'secrets']);
    const content = await readAccountFile(this.secretPath(account.accountId), credentialFileLimit, true);
    if (content) return this.checkIdentity(key, account, content);
  }

  private async refreshSavedCredential(accountId: string): Promise<CapturedCredential | undefined> {
    const source = this.source.tokenRefresh;
    if (!source) return;
    return this.index.withWriteLock(async () => {
      const state = await this.index.loadForWrite();
      if (!state.policy.codexBackgroundTokenRefresh || !this.allowTokenRefresh() || state.activeAccountId === accountId) return;
      await this.switching.requireSettled();
      const account = this.savedAccount(state, accountId);
      const key = await this.index.identityKey(true);
      const saved = await this.readSavedCredential(key, account);
      if (!saved) return;
      const candidate = source.candidate(saved.content, this.clock());
      if (!candidate) return saved;
      const path = await this.source.switchPath();
      const current = await this.switching.current(path);
      if (current) {
        const active = this.source.inspectBackup(current, this.clock());
        if (active && (identityFor(key, active.identity) === accountId ||
            source.usesRefreshToken(active.content, candidate.refreshToken))) return;
      }

      await accountDirectory(this.home, ['accounts', this.provider, 'refresh-attempts'], true);
      const attemptPath = join(this.index.directory, 'refresh-attempts', accountId);
      const fingerprint = identityFor(key, candidate.refreshToken);
      const previous = await readAccountFile(attemptPath, 2048, true);
      const attempted = previous?.toString('utf8').trim().split('\n') ?? [];
      if (attempted.includes(fingerprint)) return;
      // A timeout or crash can happen after the issuer consumes a refresh token.
      await writeAtomically(attemptPath, [fingerprint, ...attempted.slice(0, 15)].join('\n') + '\n', {
        beforePublish: async () => {
          await this.switching.assertCurrent(path, current);
          if (!this.allowTokenRefresh()) throw new RuntimeError('Codex token refresh was canceled.');
        },
      });
      const refreshed = await source.exchange(candidate, this.clock);
      if (!refreshed || refreshed.byteLength > credentialFileLimit) return;
      const verified = this.checkIdentity(key, account, refreshed);
      await writeAtomically(this.secretPath(accountId), refreshed);
      return verified;
    });
  }

  private async checkpointOutgoing(state: ProviderAccountsState, key: Buffer, path: string, current: Buffer | undefined): Promise<void> {
    if (!current) return;
    let active: CapturedCredential | undefined;
    try {
      active = this.source.inspectBackup(current, this.clock());
    } catch (error) {
      if (!(error instanceof RuntimeError)) throw error;
    }
    if (active?.refreshedAt === undefined) return;
    const outgoingId = identityFor(key, active.identity);
    const outgoing = state.accounts.find(account => account.accountId === outgoingId);
    if (!outgoing) return;
    const saved = await this.readSavedCredential(key, outgoing);
    if (!saved || active.refreshedAt <= (saved.refreshedAt ?? -1)) return;
    // Keep a provider rotation even if the subsequent switch rolls back or is interrupted.
    await writeAtomically(this.secretPath(outgoingId), current, { beforePublish: () => this.switching.assertCurrent(path, current) });
  }

  private identifyCurrentTarget(key: Buffer, account: AccountSummary, current: Buffer | undefined): CapturedCredential | undefined {
    if (!current) return;
    try {
      return this.checkIdentity(key, account, current);
    } catch (error) {
      if (!(error instanceof RuntimeError)) throw error;
    }
  }

  private async publish(credentials: readonly { accountId: string; content: Buffer }[], state: ProviderAccountsState): Promise<void> {
    await accountDirectory(this.home, ['accounts', this.provider, 'secrets'], true);
    const changed: { path: string; previous: Buffer | undefined }[] = [];
    try {
      for (const { accountId, content } of credentials) {
        const path = this.secretPath(accountId);
        const previous = await readAccountFile(path, credentialFileLimit, true);
        if (previous?.equals(content)) continue;
        await writeAtomically(path, content);
        changed.push({ path, previous });
      }
      await this.index.save(state);
    } catch (error) {
      const restored = await Promise.allSettled(changed.map(({ path, previous }) =>
        previous ? writeAtomically(path, previous) : unlink(path)));
      if (restored.some(result => result.status === 'rejected')) {
        throw new RuntimeError('The account import could not be saved and credential cleanup was incomplete.');
      }
      throw error;
    }
  }

  private secretPath(accountId: string): string {
    return join(this.index.directory, 'secrets', `${accountId}.json`);
  }
}

function withActiveAccount(state: ProviderAccountsState, account: AccountSummary | undefined,
  lockUntil = state.lockUntil): ProviderAccountsState {
  const { activeAccountId, lockUntil: previous, ...rest } = state;
  const accounts = state.accounts.map(row => account && row.accountId === account.accountId ? account : { ...row, isActive: false });
  if (account && !state.accounts.some(row => row.accountId === account.accountId)) accounts.push(account);
  return { ...rest, ...(lockUntil && { lockUntil }), ...(account && { activeAccountId: account.accountId }), accounts };
}

function isLocked(state: ProviderAccountsState, now: number): boolean {
  return Date.parse(state.lockUntil ?? '') > now;
}

function switchLock(state: ProviderAccountsState, now: number): string | undefined {
  if (!state.policy.enabled) return state.lockUntil;
  const next = lockDeadline(state.policy.lockDurationMinutes, now);
  const previous = Date.parse(state.lockUntil ?? '');
  return previous > now && (!next || previous > Date.parse(next)) ? state.lockUntil : next;
}

function lockDeadline(minutes: number, now: number): string | undefined {
  return minutes > 0 ? new Date(Math.min(maxDateMs, now + minutes * 60_000)).toISOString() : undefined;
}

function activeSummary(saved: AccountSummary, credential: CapturedCredential): AccountSummary {
  return { ...saved, isActive: true, authState: credential.authState, ...(credential.planTier && { planTier: credential.planTier }) };
}
