import { QuotaProvider, QuotaProviderSnapshot, QuotaSample, UsageQuotaSnapshot } from '../../shared/quotas';
import { agentDeckHome } from '../paths';
import { QuotaHistory } from '../quota-history';
import { checkLowQuota, checkLowQuotaReadings } from '../quota-low';
import { startQuotaResetWatcher } from '../quota-reset-watcher';
import { rememberQuotaResetReadings, rememberQuotaResets } from '../quota-resets';
import { defaultQuotaAccount, ScopedQuotaReading } from '../quota-scope';
import type { SavedQuotaRefresh } from './saved-accounts';

export interface QuotaCollectionOptions {
  home?: string;
  clock?: () => number;
}

export interface ProfileQuotaReading<P extends QuotaProvider> {
  snapshot: QuotaProviderSnapshot<P>;
  history: QuotaSample[];
}

export abstract class QuotaCollector<P extends QuotaProvider> {
  abstract readonly provider: P;
  #observations: QuotaObservations | undefined;

  constructor(readonly collectionOptions: Readonly<QuotaCollectionOptions> = {}) {}

  abstract collect(force?: boolean, savedActive?: SavedQuotaRefresh['active']): Promise<QuotaProviderSnapshot<P>>;

  async collectWithHistory(force: boolean, savedActive?: SavedQuotaRefresh['active']): Promise<ProfileQuotaReading<P>> {
    const snapshot = await this.collect(force, savedActive);
    const profile = this.historyProfile();
    const history = profile === undefined ? [] : await this.observations.readHistory(this.provider, profile);
    return { snapshot, history };
  }

  protected historyProfile(): string | undefined { return undefined; }

  protected get observations(): QuotaObservations {
    return this.#observations ??= new QuotaObservations(this.collectionOptions.home, this.collectionOptions.clock);
  }
}

export class QuotaObservations {
  private readonly history: QuotaHistory;

  constructor(private readonly home = agentDeckHome(), private readonly clock = Date.now) {
    this.history = new QuotaHistory(home, clock);
  }

  readHistory(provider: QuotaProvider, profile: string, accountId = defaultQuotaAccount): Promise<QuotaSample[]> {
    return this.history.read(provider, profile, accountId).catch(() => []);
  }

  recordHistory(snapshot: UsageQuotaSnapshot, profile: string, accountId = defaultQuotaAccount): Promise<void> {
    return this.history.record(snapshot, profile, accountId).catch(() => undefined);
  }

  // Sample fresh observations inside the cache lock. Cached readings can still restore reset schedules.
  async recordObservation(snapshot: UsageQuotaSnapshot, profile: string, accountId = defaultQuotaAccount): Promise<void> {
    await this.recordHistory(snapshot, profile, accountId);
    await checkLowQuota(snapshot, profile, this.home, accountId, this.clock()).catch(() => undefined);
  }

  async scheduleResets(snapshot: UsageQuotaSnapshot, profile: string, accountId = defaultQuotaAccount): Promise<void> {
    await rememberQuotaResets(snapshot, profile, this.home, this.clock(), accountId).catch(() => undefined);
    await this.wakeWatcher();
  }

  async scheduleSavedAlerts(readings: readonly ScopedQuotaReading[], profile: string): Promise<void> {
    if (!readings.length) return;
    const now = this.clock();
    await Promise.all([
      rememberQuotaResetReadings(readings, profile, this.home, now).catch(() => undefined),
      checkLowQuotaReadings(readings, profile, this.home, now).catch(() => undefined),
    ]);
    await this.wakeWatcher();
  }

  async wakeWatcher(): Promise<void> {
    await startQuotaResetWatcher(this.home);
  }
}
