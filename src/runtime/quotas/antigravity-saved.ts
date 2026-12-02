import { AccountSummary } from '../../shared/accounts';
import { AccountQuotaCardSnapshot, AntigravityQuotaSnapshot, QuotaSample } from '../../shared/quotas';
import { AntigravityAccountVault } from '../accounts/antigravity';
import { hash, json, RuntimeError } from '../files';
import { QuotaHistory } from '../quota-history';
import { checkLowQuotaReadings } from '../quota-low';
import { startQuotaResetWatcher } from '../quota-reset-watcher';
import { rememberQuotaResetReadings } from '../quota-resets';
import { quotaSnapshotPath, ScopedQuotaReading } from '../quota-scope';
import { AntigravityHub, AntigravityHubAccount, AntigravityHubSource, antigravityRequestTimeoutMs } from '../sources/antigravity-source';
import { normalizeVerifiedAntigravityQuota, parseAntigravitySnapshot } from './antigravity-format';
import { SavedAccountQuotaCollector, SavedQuotaRefresh } from './saved-accounts';
import { SharedQuotaCache } from './shared-cache';

const unavailable: AntigravityQuotaSnapshot = { provider: 'antigravity', status: 'unavailable' };
const maxProbedHubs = 8;
const concurrency = 4;

interface AccountHub {
  hub: AntigravityHub;
  account: AntigravityHubAccount;
}

export class AntigravitySavedQuotas implements SavedAccountQuotaCollector {
  private readonly history: QuotaHistory;

  constructor(
    private readonly home: string,
    private readonly roots: () => readonly string[],
    private readonly source: AntigravityHubSource,
    private readonly vault: AntigravityAccountVault,
    private readonly enabled: () => boolean,
    private readonly clock = Date.now,
  ) {
    this.history = new QuotaHistory(home, clock);
  }

  async refreshSet(force: boolean): Promise<SavedQuotaRefresh> {
    const { profile, accounts, hubs } = await this.scan();
    const activeAccount = accounts.find(account => account.isActive);
    const active = activeAccount ? this.read(activeAccount, hubs.get(activeAccount.accountId), profile, force)
      : Promise.resolve(undefined);
    return { active, accounts: this.readAll(accounts, hubs, active, profile, force) };
  }

  async collectAll(force: boolean): Promise<AccountQuotaCardSnapshot[]> {
    return (await this.refreshSet(force)).accounts;
  }

  async collect(accountId: string, force: boolean): Promise<AccountQuotaCardSnapshot> {
    const { profile, accounts, hubs } = await this.scan();
    const target = accounts.find(account => account.accountId === accountId);
    if (!target) throw new RuntimeError('No saved Antigravity account matches that ID.');
    const card = await this.read(target, hubs.get(accountId), profile, force);
    await this.recordAlerts([card], profile);
    return card;
  }

  readHistory(accountId: string, profile = json(this.roots())): Promise<QuotaSample[]> {
    return this.history.read('antigravity', profile, accountId).catch(() => []);
  }

  private async scan() {
    const roots = this.roots();
    const profile = json(roots);
    const hubs = new Map<string, AccountHub>();
    if (!this.enabled()) return { profile, hubs, accounts: [] };
    const discovered = (await this.source.discoverAll(roots)).slice(0, maxProbedHubs);
    const readings = await Promise.all(discovered.map(async hub => {
      const account = await this.source.readAccount(hub).catch(() => undefined);
      return account && { hub, account };
    }));
    if (!this.enabled()) return { profile, hubs, accounts: [] };
    const distinct = new Map<string, AccountHub>();
    for (const entry of readings) {
      if (entry && !distinct.has(entry.account.identity)) distinct.set(entry.account.identity, entry);
    }
    const { state, ids } = await this.vault.observe([...distinct.values()].map(entry => entry.account), readings.find(Boolean)?.account);
    for (const [identity, id] of ids) {
      const entry = distinct.get(identity);
      if (entry) hubs.set(id, entry);
    }
    return { profile, hubs, accounts: state.accounts };
  }

  private async readAll(accounts: readonly AccountSummary[], hubs: ReadonlyMap<string, AccountHub>,
    active: SavedQuotaRefresh['active'], profile: string, force: boolean): Promise<AccountQuotaCardSnapshot[]> {
    const cards: AccountQuotaCardSnapshot[] = [];
    for (let offset = 0; offset < accounts.length; offset += concurrency) {
      const batch = accounts.slice(offset, offset + concurrency);
      for (const card of await Promise.all(batch.map(account => account.isActive ? active :
        this.read(account, hubs.get(account.accountId), profile, force)))) {
        if (card) cards.push(card);
      }
    }
    if (!this.enabled()) return [];
    await this.recordAlerts(cards, profile);
    return cards;
  }

  private async read(account: AccountSummary, entry: AccountHub | undefined, profile: string,
    force: boolean): Promise<AccountQuotaCardSnapshot> {
    const { accountId, label, isActive, planTier } = account;
    const path = quotaSnapshotPath(this.home, 'antigravity', profile, accountId);
    const cache = new SharedQuotaCache(path, parseAntigravitySnapshot, {
      busySnapshot: unavailable, clock: this.clock, waitMs: 2 * antigravityRequestTimeoutMs + 500, retainLastAvailable: true,
    });
    const live = entry && this.enabled() ? await cache.load(force ? 15_000 : 120_000,
      () => this.collectHub(entry, accountId, profile)) : unavailable;
    const captured = live.status === 'available' ? live : await cache.readLastAvailable();
    const snapshot = captured?.status === 'available' ? captured : unavailable;
    const hint = live.status === 'available' ? undefined : entry ? 'Waiting for quotas that match this Antigravity sign-in.'
      : 'Open Antigravity with this account to refresh its quotas.';
    return {
      schemaVersion: 1, provider: 'antigravity', accountId, accountLabel: label, isActive, profileHash: hash(profile),
      status: snapshot.status, source: live.status === 'available' ? 'local-hub' : 'cached-inactive',
      windows: snapshot.status === 'available' ? snapshot.windows : [],
      ...(snapshot.status === 'available' && { observedAt: snapshot.observedAt }),
      ...(planTier && { planTier }), ...(hint && { hint }),
    };
  }

  private async collectHub(entry: AccountHub, accountId: string, profile: string): Promise<{ snapshot: AntigravityQuotaSnapshot } | undefined> {
    if (!this.enabled()) return;
    try {
      const payload = await this.source.readQuotaSummary(entry.hub);
      const confirmed = await this.source.readAccount(entry.hub);
      if (entry.account.identity !== confirmed?.identity) return { snapshot: unavailable };
      if (!this.enabled()) return;
      const snapshot = normalizeVerifiedAntigravityQuota(payload, confirmed, this.clock());
      await this.history.record(snapshot, profile, accountId).catch(() => undefined);
      return { snapshot };
    } catch {
      return { snapshot: unavailable };
    }
  }

  private async recordAlerts(cards: readonly AccountQuotaCardSnapshot[], profile: string): Promise<void> {
    const readings: ScopedQuotaReading[] = cards.flatMap(card => card.source === 'local-hub' &&
      card.observedAt && card.windows.some(window => window.resetsAt) ? [{
        provider: card.provider, observedAt: card.observedAt, windows: card.windows,
        accountId: card.accountId, accountLabel: card.accountLabel, mirrorsProfile: card.isActive,
      }] : []);
    if (!readings.length || !this.enabled()) return;
    await Promise.all([
      rememberQuotaResetReadings(readings, profile, this.home, this.clock()).catch(() => undefined),
      checkLowQuotaReadings(readings, profile, this.home, this.clock()).catch(() => undefined),
    ]);
    await startQuotaResetWatcher(this.home).catch(() => undefined);
  }
}
