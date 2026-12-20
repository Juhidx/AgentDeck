import { dirname } from 'node:path';
import { AccountSummary, AccountSwitchResult, AutoSwitchSettings, ProviderAccountsState, readAutoSwitchSettings } from '../../shared/accounts';
import { AccountQuotaCardSnapshot } from '../../shared/quotas';
import { hash, RuntimeError } from '../files';
import { chooseAutoSwitchAccount } from './auto-switch-policy';
import type { QuotaSwitchResult } from './capabilities';
import type { CapturedCredential } from './credentials';
import { AccountIndexStore } from './index-store';
import { validateProviderPolicy } from './provider-policy';
import type { SavedTokenRefresh } from './saved-token-refresh';
import { CredentialSwitch } from './switch';

const maxDateMs = 8.64e15;

export interface SwitchDestination {
  path: string;
  before: Buffer | undefined;
  lockUntil: string | undefined;
  beforePublish?: () => void;
}

interface AutoSwitchCredentials {
  savedAccount(state: ProviderAccountsState, accountId: string): AccountSummary;
  identifyCurrentTarget(key: Buffer, account: AccountSummary, current: Buffer): CapturedCredential | undefined;
  readSavedCredential(key: Buffer, account: AccountSummary): Promise<CapturedCredential | undefined>;
  replaceActive(state: ProviderAccountsState, key: Buffer, selected: AccountSummary, credential: CapturedCredential,
    destination: SwitchDestination): Promise<AccountSwitchResult>;
}

export class AutoSwitchService {
  constructor(
    private readonly index: AccountIndexStore,
    private readonly switching: CredentialSwitch,
    private readonly switchPath: () => Promise<string>,
    private readonly credentials: AutoSwitchCredentials,
    private readonly clock: () => number,
    private readonly tokenRefresh?: Pick<SavedTokenRefresh, 'requireSettled'>,
  ) {}

  async updateAutoSwitchSettings(input: AutoSwitchSettings): Promise<void> {
    const settings = readAutoSwitchSettings(input);
    if (!settings) throw new RuntimeError('Enter valid thresholds and a nonnegative lock duration.');
    validateProviderPolicy(this.index.provider, settings);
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
    if (cards.length < 2 || !allowed()) return;
    const initial = await this.index.list();
    const initialNow = this.clock();
    if (!initial.policy.enabled || isLocked(initial, initialNow)) return;
    const initialPath = await this.switchPath();
    const initialProfile = hash(dirname(initialPath));
    const initialScoped = cards.filter(card => card.provider === this.index.provider && card.profileHash === initialProfile);
    const initialActive = initialScoped.find(card => card.isActive);
    if (!initialActive) return;
    const initialSavedIds = new Set(initial.accounts.map(account => account.accountId));
    const initialEligible = initialScoped.filter(card => initialSavedIds.has(card.accountId));
    if (!chooseAutoSwitchAccount(initialEligible, initialActive.accountId, initial.policy, initialNow)) return;
    return this.index.withWriteLock(async () => {
      const state = await this.index.loadForWrite();
      const now = this.clock();
      if (!state.policy.enabled || isLocked(state, now) || !allowed()) return;
      const path = await this.switchPath();
      const profile = hash(dirname(path));
      const scoped = cards.filter(card => card.provider === this.index.provider && card.profileHash === profile);
      const observedActive = scoped.find(card => card.isActive);
      if (!observedActive) return;
      const savedIds = new Set(state.accounts.map(account => account.accountId));
      const eligible = scoped.filter(card => savedIds.has(card.accountId));
      const targetId = chooseAutoSwitchAccount(eligible, observedActive.accountId, state.policy, now);
      if (!targetId) return;
      await this.switching.requireSettled();
      const current = await this.switching.current(path);
      const key = await this.index.identityKey(true);
      const active = this.credentials.savedAccount(state, observedActive.accountId);
      if (!current || this.credentials.identifyCurrentTarget(key, active, current)?.authState !== 'ok') return;
      const target = this.credentials.savedAccount(state, targetId);
      await this.tokenRefresh?.requireSettled(targetId);
      const credential = await this.credentials.readSavedCredential(key, target);
      if (credential?.authState !== 'ok' || !allowed()) return;
      const result = await this.credentials.replaceActive(state, key, target, credential, {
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
}

function isLocked(state: ProviderAccountsState, now: number): boolean {
  return Date.parse(state.lockUntil ?? '') > now;
}

export function switchLock(state: ProviderAccountsState, now: number): string | undefined {
  if (!state.policy.enabled) return state.lockUntil;
  const next = lockDeadline(state.policy.lockDurationMinutes, now);
  const previous = Date.parse(state.lockUntil ?? '');
  return previous > now && (!next || previous > Date.parse(next)) ? state.lockUntil : next;
}

function lockDeadline(minutes: number, now: number): string | undefined {
  return minutes > 0 ? new Date(Math.min(maxDateMs, now + minutes * 60_000)).toISOString() : undefined;
}
