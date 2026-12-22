import { createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { AccountSummary, AutoSwitchPolicy, isSavedAccountId, MultiAccountProvider, ProviderAccountsState } from '../../shared/accounts';
import { json, object, quarantineCorruptFile, RuntimeError, writeAtomically } from '../files';
import { LockBusyError, withFileLock } from '../locks';
import { safeAccountLabel } from '../private-text';
import { FileReadCache } from '../read-cache';
import { isoTimestamp, percentage } from '../../shared/validation';
import { accountDirectory, readAccountFile } from './private-files';
import { accountProviderPolicies } from './provider-policy';

const accountIndexCache = new FileReadCache<ProviderAccountsState>(16);

const indexLimit = 512 * 1024;
const keySize = 32;
export const maxSavedAccounts = 1024;
const planNames: Readonly<Record<string, string>> = {
  free: 'Free', plus: 'Plus', pro: 'Pro', prolite: 'Pro', promax: 'Pro (Max)', 'pro (max)': 'Pro (Max)',
  max: 'Max', ultra: 'Ultra', team: 'Team',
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
    const reading = await this.read(true);
    if ('state' in reading) return reading.state;
    return this.withWriteLock(async () => {
      const current = await this.read(false);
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

  async readIfValid(): Promise<ProviderAccountsState | undefined> {
    const reading = await this.read(false);
    return 'state' in reading ? reading.state : undefined;
  }

  async loadForWrite(): Promise<ProviderAccountsState> {
    const reading = await this.read(false);
    if ('state' in reading) return reading.state;
    await this.quarantine(reading.corrupt).catch(() => undefined);
    throw new RuntimeError('The account index is damaged. Restore a valid index before changing saved accounts.');
  }

  async save(state: ProviderAccountsState): Promise<void> {
    const data = json(state);
    if (Buffer.byteLength(data) > indexLimit) throw new RuntimeError('The account index exceeds the supported size.');
    await writeAtomically(this.path, data);
    accountIndexCache.delete(this.path);
  }

  async rename(accountId: string, label: string): Promise<AccountSummary> {
    if (!isSavedAccountId(accountId)) throw new RuntimeError('No saved account matches that ID.');
    const displayLabel = accountLabel(label);
    return this.withWriteLock(async () => {
      const state = await this.loadForWrite();
      const existing = state.accounts.find(account => account.accountId === accountId);
      if (!existing) throw new RuntimeError('No saved account matches that ID.');
      const updated: AccountSummary = { ...existing, label: displayLabel };
      if (existing.label !== displayLabel) {
        await this.save({
          ...state,
          accounts: state.accounts.map(account => account.accountId === accountId ? updated : account),
        });
      }
      return updated;
    });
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
    try {
      return await withFileLock(join(this.directory, 'write.lock'), write, { retries: 9, baseDelayMs: 20, maxDelayMs: 100 });
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
      throw new RuntimeError('Another AgentDeck operation is updating the account vault. Try again shortly.');
    }
  }

  private emptyState(): ProviderAccountsState {
    return { schemaVersion: 1, provider: this.provider, policy: defaultPolicy(this.provider), accounts: [] };
  }

  private async read(useCache: boolean): Promise<IndexRead> {
    if (!(await accountDirectory(this.home, ['accounts', this.provider]))) return { state: this.emptyState() };
    if (!useCache) return this.readUncached();
    let corrupt: Buffer | undefined;
    try {
      const cached = await accountIndexCache.read(this.path, async () => {
        const result = await this.readUncached();
        if ('corrupt' in result) {
          corrupt = result.corrupt;
          throw new CorruptIndexSignal();
        }
        return result.state;
      });
      return { state: cached ? structuredClone(cached) : this.emptyState() };
    } catch (error) {
      if (error instanceof CorruptIndexSignal && corrupt) return { corrupt };
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { state: this.emptyState() };
      throw error;
    }
  }

  private async readUncached(): Promise<IndexRead> {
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
    accountIndexCache.delete(this.path);
    await quarantineCorruptFile(this.path, content, { keepOriginal: true, clock: this.clock });
  }
}

class CorruptIndexSignal extends Error {}

export function accountLabel(input: string): string {
  const clean = safeAccountLabel(input);
  if (!clean) {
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
    ...accountProviderPolicies[provider].defaults,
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
    ...(fiveHourRemainingThreshold !== undefined && { fiveHourRemainingThreshold }),
    ...accountProviderPolicies[provider].parseFields?.(policy) };
  return result;
}

function parseState(value: Record<string, unknown> | undefined, provider: MultiAccountProvider): ProviderAccountsState | undefined {
  if (value?.schemaVersion !== 1 || value.provider !== provider || !Array.isArray(value.accounts) ||
      value.accounts.length > maxSavedAccounts) return;
  const policy = parsePolicy(value.policy, provider);
  if (!policy) return;
  const accounts: AccountSummary[] = [];
  const seen = new Set<string>();
  const lockUntil = isoTimestamp(value.lockUntil);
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
  if (!accountProviderPolicies[provider].storageModes.includes(storageMode)) return;
  if (authState !== 'ok' && authState !== 'expired' && authState !== 'missing' && authState !== 'unsupported') return;
  const portableOwner = typeof value.portableOwner === 'string' && value.portableOwner.startsWith(provider + ':') &&
    /^[a-z]+:[a-f0-9]{24}$/.test(value.portableOwner) ? value.portableOwner : undefined;
  const planTier = accountPlan(value.planTier);
  const lastObservedAt = isoTimestamp(value.lastObservedAt);
  try {
    return { provider, accountId, label: accountLabel(value.label), storageMode, authState, resetGrantCount, isActive: false,
      ...(portableOwner && { portableOwner }), ...(planTier && { planTier }), ...(lastObservedAt && { lastObservedAt }) };
  } catch {
    return;
  }
}
