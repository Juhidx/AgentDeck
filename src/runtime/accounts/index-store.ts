import { createHmac, randomBytes } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { AccountSummary, AutoSwitchPolicy, MultiAccountProvider, ProviderAccountsState } from '../../shared/accounts';
import { json, localDirectory, object, RuntimeError, writeAtomically } from '../files';
import { LockBusyError, withFileLock } from '../locks';
import { accountDirectory, readAccountFile } from './private-files';

const indexLimit = 512 * 1024;
const keySize = 32;
const quarantineLimit = 3;
export const maxSavedAccounts = 1024;
const quarantineName = /^index\.json\.corrupt-(\d{1,15})$/;
const planNames: Readonly<Record<string, string>> = {
  free: 'Free', plus: 'Plus', pro: 'Pro', max: 'Max', ultra: 'Ultra', team: 'Team',
  business: 'Business', enterprise: 'Enterprise', edu: 'Edu',
};

type IndexRead = { state: ProviderAccountsState } | { corrupt: Buffer };

export class AccountIndexStore {
  readonly directory: string;
  private readonly path: string;

  constructor(
    private readonly home: string,
    readonly provider: MultiAccountProvider,
    private readonly warn: (message: string) => void = () => undefined,
    private readonly clock = Date.now,
  ) {
    this.directory = join(home, 'accounts', provider);
    this.path = join(this.directory, 'index.json');
  }

  async list(): Promise<ProviderAccountsState> {
    const reading = await this.read();
    if ('state' in reading) return reading.state;
    return this.withWriteLock(async () => {
      const current = await this.read();
      if ('state' in current) return current.state;
      try {
        await this.quarantine(current.corrupt);
        this.warn('The account index is damaged. A private quarantine copy was saved.');
      } catch {
        this.warn('The account index is damaged and a private quarantine copy could not be saved.');
      }
      return this.emptyState();
    });
  }

  async loadForWrite(): Promise<ProviderAccountsState> {
    const reading = await this.read();
    if ('state' in reading) return reading.state;
    await this.quarantine(reading.corrupt).catch(() => undefined);
    throw new RuntimeError('The account index is damaged. Restore a valid index before changing saved accounts.');
  }

  async save(state: ProviderAccountsState): Promise<void> {
    const data = json(state);
    if (Buffer.byteLength(data) > indexLimit) throw new RuntimeError('The account index exceeds the supported size.');
    await writeAtomically(this.path, data);
  }

  async readIdentityKey(): Promise<Buffer | undefined> {
    const key = await readAccountFile(join(this.directory, 'identity.key'), keySize, true);
    return key?.length === keySize ? key : undefined;
  }

  async identityKey(hasAccounts: boolean): Promise<Buffer> {
    const path = join(this.directory, 'identity.key');
    const key = await readAccountFile(path, keySize, true);
    if (key?.length === keySize) return key;
    if (key || hasAccounts) throw new RuntimeError('The account vault identity key is missing or damaged.');
    const created = randomBytes(keySize);
    await writeAtomically(path, created, { createOnly: true });
    return created;
  }

  async withWriteLock<T>(write: () => Promise<T>): Promise<T> {
    await accountDirectory(this.home, ['accounts', this.provider], true);
    for (let attempt = 0; ; attempt++) {
      try {
        return await withFileLock(join(this.directory, 'write.lock'), write);
      } catch (error) {
        if (!(error instanceof LockBusyError)) throw error;
        if (attempt >= 9) throw new RuntimeError('Another AgentDeck operation is updating the account vault. Try again shortly.');
        await setTimeout(30 + attempt * 12);
      }
    }
  }

  private emptyState(): ProviderAccountsState {
    return { schemaVersion: 1, provider: this.provider, policy: defaultPolicy(this.provider), accounts: [] };
  }

  private async read(): Promise<IndexRead> {
    if (!(await accountDirectory(this.home, ['accounts', this.provider]))) return { state: this.emptyState() };
    const data = await readAccountFile(this.path, indexLimit, true);
    if (!data) return { state: this.emptyState() };
    let value: Record<string, unknown> | undefined;
    try {
      value = object(JSON.parse(data.toString('utf8')));
    } catch {
      return { corrupt: data };
    }
    if (typeof value?.schemaVersion === 'number' && value.schemaVersion > 1) {
      throw new RuntimeError('The account index requires a newer version of AgentDeck.');
    }
    const state = parseState(value, this.provider);
    return state ? { state } : { corrupt: data };
  }

  private async quarantine(content: Buffer): Promise<void> {
    const matches = (await localDirectory(this.directory)).flatMap(entry => {
      const epoch = quarantineName.exec(entry.name)?.[1];
      return entry.isFile() && epoch ? [{ name: entry.name, epoch: Number(epoch) }] : [];
    }).sort((a, b) => b.epoch - a.epoch);
    const newest = matches[0];
    if (newest) {
      const previous = await readAccountFile(join(this.directory, newest.name), indexLimit, true).catch(() => undefined);
      if (previous?.equals(content)) return;
    }
    const next = Math.max(this.clock(), newest ? newest.epoch + 1 : 0);
    await writeAtomically(`${this.path}.corrupt-${next}`, content, { createOnly: true });
    for (const old of matches.slice(quarantineLimit - 1)) await unlink(join(this.directory, old.name));
  }
}

export function accountLabel(input: string): string {
  const clean = input.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]');
  if (!clean || Array.from(clean).length > 80 || /\b(?:sk-[\w-]{10,}|gh[pousr]_[\w]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/i.test(clean)) {
    throw new RuntimeError('Use an account label of 1 to 80 characters without credentials.');
  }
  return clean;
}

export function accountPlan(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const key = value.toLowerCase();
  if (Object.hasOwn(planNames, key)) return planNames[key];
}

function defaultPolicy(provider: MultiAccountProvider): AutoSwitchPolicy {
  return {
    enabled: false, weeklyRemainingThreshold: 5, lockDurationMinutes: 30,
    ...(provider === 'codex' && { codexBackgroundTokenRefresh: false, codexDesktopRestart: 'manual' }),
  };
}

function parsePolicy(input: unknown, provider: MultiAccountProvider): AutoSwitchPolicy | undefined {
  const policy = object(input);
  if (!policy || typeof policy.enabled !== 'boolean' || !percentage(policy.weeklyRemainingThreshold) ||
      typeof policy.lockDurationMinutes !== 'number' || !Number.isSafeInteger(policy.lockDurationMinutes) ||
      policy.lockDurationMinutes < 0 ||
      (policy.fiveHourRemainingThreshold !== undefined && !percentage(policy.fiveHourRemainingThreshold))) return;
  const { enabled, weeklyRemainingThreshold, lockDurationMinutes, fiveHourRemainingThreshold } = policy;
  const result: AutoSwitchPolicy = { enabled, weeklyRemainingThreshold, lockDurationMinutes,
    ...(fiveHourRemainingThreshold !== undefined && { fiveHourRemainingThreshold }) };
  if (provider === 'codex') {
    if (typeof policy.codexBackgroundTokenRefresh === 'boolean') result.codexBackgroundTokenRefresh = policy.codexBackgroundTokenRefresh;
    const restart = policy.codexDesktopRestart;
    if (restart === 'off' || restart === 'manual' || restart === 'auto') result.codexDesktopRestart = restart;
  }
  return result;
}

function percentage(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 100;
}

function date(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const millis = Date.parse(value);
  if (Number.isFinite(millis)) return new Date(millis).toISOString();
}

function parseState(value: Record<string, unknown> | undefined, provider: MultiAccountProvider): ProviderAccountsState | undefined {
  if (value?.schemaVersion !== 1 || value.provider !== provider || !Array.isArray(value.accounts) ||
      value.accounts.length > maxSavedAccounts) return;
  const policy = parsePolicy(value.policy, provider);
  if (!policy) return;
  const accounts: AccountSummary[] = [];
  const seen = new Set<string>();
  const lockUntil = date(value.lockUntil);
  for (const item of value.accounts) {
    const account = parseAccount(item, provider);
    if (!account || seen.has(account.accountId)) return;
    seen.add(account.accountId);
    accounts.push(account);
  }
  const active = value.activeAccountId;
  const activeAccountId = typeof active === 'string' && seen.has(active) ? active : undefined;
  return {
    schemaVersion: 1, provider, policy, ...(lockUntil && { lockUntil }), ...(activeAccountId && { activeAccountId }),
    accounts: accounts.map(account => ({ ...account, isActive: account.accountId === activeAccountId })),
  };
}

export function isSavedAccountId(value: unknown): value is string {
  return typeof value === 'string' && /^acct_[a-z\d_-]{1,90}$/.test(value);
}

export function identityFor(key: Buffer, identity: string): string {
  return `acct_${createHmac('sha256', key).update(identity).digest('hex').slice(0, 32)}`;
}

function parseAccount(input: unknown, provider: MultiAccountProvider): AccountSummary | undefined {
  const value = object(input);
  if (value?.provider !== provider || !isSavedAccountId(value.accountId) ||
      typeof value.label !== 'string' || value.label.length > 200 ||
      typeof value.resetGrantCount !== 'number' || !Number.isSafeInteger(value.resetGrantCount) || value.resetGrantCount < 0) return;
  const { accountId, storageMode, authState, resetGrantCount } = value;
  if (storageMode !== 'vault-file' && storageMode !== 'macos-keychain' && storageMode !== 'hub-managed') return;
  if (provider === 'antigravity' ? storageMode !== 'hub-managed' :
    storageMode !== 'vault-file' && (provider !== 'claude' || storageMode !== 'macos-keychain')) return;
  if (authState !== 'ok' && authState !== 'expired' && authState !== 'missing' && authState !== 'unsupported') return;
  const planTier = accountPlan(value.planTier);
  const lastObservedAt = date(value.lastObservedAt);
  try {
    return { provider, accountId, label: accountLabel(value.label), storageMode, authState, resetGrantCount, isActive: false,
      ...(planTier && { planTier }), ...(lastObservedAt && { lastObservedAt }) };
  } catch {
    return;
  }
}
