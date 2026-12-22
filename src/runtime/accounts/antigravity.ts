import { AccountSummary, AccountSwitchResult, ProviderAccountsState } from '../../shared/accounts';
import { isTransientFileError, RuntimeError } from '../files';
import { agentDeckHome, antigravityHomes } from '../paths';
import { AntigravityHubAccount, AntigravityHubSource } from '../sources/antigravity-hub';
import { AccountIndexStore, accountLabel, accountPlan, identityFor, maxSavedAccounts } from './index-store';
import type { AccountVault, HubAccountVault } from './capabilities';

export class AntigravityAccountVault implements AccountVault, HubAccountVault {
  readonly provider = 'antigravity';
  private readonly index: AccountIndexStore;

  constructor(
    home = agentDeckHome(),
    warn?: (message: string) => void,
    private readonly roots: () => readonly string[] = antigravityHomes,
    private readonly source: Pick<AntigravityHubSource, 'discoverAll' | 'readAccount'> = new AntigravityHubSource(),
    private readonly enabled = () => true,
  ) {
    this.index = new AccountIndexStore(home, this.provider, warn);
  }

  async list(): Promise<ProviderAccountsState> {
    const state = await this.index.list();
    if (!state.accounts.length || !this.enabled()) return markActive(state);
    const [key, active] = await Promise.all([this.index.readIdentityKey(), this.readActive()]);
    return markActive(state, key && active && identityFor(key, active.identity));
  }

  rename(accountId: string, label: string): Promise<AccountSummary> {
    return this.index.rename(accountId, label);
  }

  async importCurrent(label?: string): Promise<AccountSummary> {
    if (!this.enabled()) throw new RuntimeError('Enable Antigravity quota reads before checking the local sign-in.');
    const displayLabel = label === undefined ? undefined : accountLabel(label);
    const active = await this.readActive();
    if (!active) throw new RuntimeError('Sign in to Antigravity and keep its local hub running, then try again.');
    const { state } = await this.observe([active], active, displayLabel);
    const account = state.accounts.find(row => row.accountId === state.activeAccountId);
    if (!account) throw new RuntimeError('The Antigravity account list is full.');
    return account;
  }

  async observe(readings: readonly AntigravityHubAccount[], active?: AntigravityHubAccount, label?: string) {
    if (!readings.length) return { state: markActive(await this.index.list()), ids: new Map<string, string>() };
    try {
      const [existingState, existingKey] = await Promise.all([this.index.readIfValid(), this.index.readIdentityKey()]);
      if (existingState && existingKey) {
        const fastPath = evaluateObservation(existingState, existingKey, readings, active, label, this.provider);
        if (!fastPath.updated) return { state: fastPath.state, ids: fastPath.ids };
      }
    } catch (error) {
      if (!isTransientFileError(error)) throw error;
    }
    return this.index.withWriteLock(async () => {
      const state = await this.index.loadForWrite();
      const key = await this.index.identityKey(state.accounts.length > 0);
      const result = evaluateObservation(state, key, readings, active, label, this.provider);
      if (result.updated) await this.index.save(result.stored);
      return { state: result.state, ids: result.ids };
    });
  }

  async switchTo(accountId: string): Promise<AccountSwitchResult> {
    if (!this.enabled()) throw new RuntimeError('Enable Antigravity quota reads before checking the local sign-in.');
    const state = await this.list();
    const selected = state.accounts.find(account => account.accountId === accountId);
    if (!selected) throw new RuntimeError('No saved Antigravity account matches that ID.');
    if (!selected.isActive) throw new RuntimeError('Sign in to that account in Antigravity, then check the active sign-in again.');
    return { account: selected, changed: false };
  }

  async credentialStore(): Promise<'hub-managed'> { return 'hub-managed'; }

  private async readActive(): Promise<AntigravityHubAccount | undefined> {
    if (!this.enabled()) return;
    const hubs = (await this.source.discoverAll(this.roots())).slice(0, 8);
    if (!this.enabled()) return;
    const readings = await Promise.all(hubs.map(hub => this.source.readAccount(hub).catch(() => undefined)));
    if (this.enabled()) return readings.find(Boolean);
  }
}

function evaluateObservation(
  state: ProviderAccountsState,
  key: Buffer,
  readings: readonly AntigravityHubAccount[],
  active: AntigravityHubAccount | undefined,
  label: string | undefined,
  provider: 'antigravity',
): { stored: ProviderAccountsState; state: ProviderAccountsState; ids: Map<string, string>; updated: boolean } {
  const accounts = new Map(state.accounts.map(account => [account.accountId, { ...account, isActive: false }]));
  const ids = new Map<string, string>();
  let updated = false;
  for (const reading of readings) {
    const accountId = identityFor(key, reading.identity);
    const previous = accounts.get(accountId);
    if (!previous && accounts.size >= maxSavedAccounts) continue;
    const planTier = accountPlan(reading.plan) ?? previous?.planTier;
    const displayLabel = (reading.identity === active?.identity ? label : undefined) ??
      previous?.label ?? `Antigravity account ${accounts.size + 1}`;
    ids.set(reading.identity, accountId);
    const portableOwner = reading.portableOwner ?? previous?.portableOwner;
    if (previous?.label === displayLabel && previous?.planTier === planTier && previous?.portableOwner === portableOwner) continue;
    accounts.set(accountId, {
      ...previous, ...(portableOwner && { portableOwner }), provider, accountId, label: displayLabel, isActive: false, authState: 'ok',
      storageMode: 'hub-managed', resetGrantCount: previous?.resetGrantCount ?? 0, ...(planTier && { planTier }),
    });
    updated = true;
  }
  const stored = markActive({ ...state, accounts: [...accounts.values()] });
  const activeAccountId = active && ids.get(active.identity);
  return { stored, state: markActive(stored, activeAccountId), ids, updated };
}

function markActive(state: ProviderAccountsState, activeAccountId?: string): ProviderAccountsState {
  const { activeAccountId: previous, ...stored } = state;
  const active = state.accounts.some(account => account.accountId === activeAccountId) ? activeAccountId : undefined;
  return {
    ...stored, ...(active && { activeAccountId: active }),
    accounts: state.accounts.map(account => ({ ...account, isActive: account.accountId === active })),
  };
}
