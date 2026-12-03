import { AntigravityQuotaSnapshot, AntigravityQuotaWindow } from '../../shared/quotas';
import { AntigravityAccountVault } from '../accounts/antigravity';
import type { HubAccountVault } from '../accounts/capabilities';
import { hash, json } from '../files';
import { agentDeckHome, antigravityHomes, antigravityTranscriptHomes } from '../paths';
import { defaultQuotaAccount, quotaSnapshotPath } from '../quota-scope';
import { AntigravityHubSource, antigravityRequestTimeoutMs, readAntigravityContext } from '../sources/antigravity-source';
import { AntigravityCliQuotaSource, antigravityCliTimeoutMs } from '../sources/antigravity-cli';
import { normalizeAntigravityCliQuota, normalizeAntigravityQuota, parseAntigravitySnapshot } from './antigravity-format';
import { AntigravitySavedQuotas } from './antigravity-saved';
import { ProfileQuotaReading, QuotaCollector, QuotaCollectionOptions } from './base';
import { SavedQuotaRefresh } from './saved-accounts';
import { SharedQuotaCache } from './shared-cache';

export { normalizeAntigravityCliQuota, normalizeAntigravityQuota } from './antigravity-format';

const refreshIntervalMs = 120_000;
const manualRefreshFloorMs = 15_000;
const unavailable: AntigravityQuotaSnapshot = { provider: 'antigravity', status: 'unavailable' };
const disabled: AntigravityQuotaSnapshot = { ...unavailable, disabled: true };

interface AntigravityCollectorOptions extends QuotaCollectionOptions {
  roots?: () => readonly string[];
  contextRoots?: () => readonly string[];
  source?: AntigravityHubSource;
  cli?: AntigravityCliQuotaSource;
  cliFallback?: () => boolean;
  enabled?: () => boolean;
  vault?: HubAccountVault;
}

interface AntigravityProfileReading {
  snapshot: AntigravityQuotaSnapshot;
  historyScope?: { profile: string; accountId?: string };
}

export class AntigravityQuotaCollector extends QuotaCollector<'antigravity'> {
  readonly provider = 'antigravity';
  readonly saved: AntigravitySavedQuotas;
  private readonly source: AntigravityHubSource;

  constructor(private readonly options: AntigravityCollectorOptions = {}) {
    super(options);
    const { roots = antigravityHomes, home = agentDeckHome(), enabled = () => true, clock } = options;
    this.source = options.source ?? new AntigravityHubSource();
    const vault = options.vault ?? new AntigravityAccountVault(home, undefined, roots, this.source, enabled);
    this.saved = new AntigravitySavedQuotas(home, roots, this.source, vault, enabled, clock);
  }

  override async collect(force = false, savedActive?: SavedQuotaRefresh['active']): Promise<AntigravityQuotaSnapshot> {
    return (await this.collectProfile(force, savedActive)).snapshot;
  }

  override async collectWithHistory(force: boolean, savedActive?: SavedQuotaRefresh['active']): Promise<ProfileQuotaReading<'antigravity'>> {
    const { snapshot, historyScope } = await this.collectProfile(force, savedActive);
    const history = historyScope
      ? await this.observations.readHistory(this.provider, historyScope.profile, historyScope.accountId) : [];
    return { snapshot, history };
  }

  private async collectProfile(force: boolean, savedActive?: SavedQuotaRefresh['active']): Promise<AntigravityProfileReading> {
    const { roots = antigravityHomes, contextRoots, enabled = () => true } = this.options;
    if (!enabled()) return { snapshot: disabled };
    const dataRoots = roots();
    const transcripts = contextRoots?.() ?? (this.options.roots ? dataRoots : antigravityTranscriptHomes());
    const profile = json(dataRoots);
    const [quota, context] = await Promise.all([
      this.collectProfileQuota(force, dataRoots, profile, enabled, savedActive),
      readAntigravityContext(transcripts),
    ]);
    const { snapshot, accountId } = quota;
    if (!enabled()) return { snapshot: disabled };
    if (snapshot.status !== 'available') {
      return { snapshot: context
        ? { provider: this.provider, status: 'available', observedAt: context.active.observedAt, windows: [], context } : snapshot };
    }
    return { snapshot: context ? { ...snapshot, context } : snapshot, historyScope: { profile, ...(accountId && { accountId }) } };
  }

  private async collectProfileQuota(force: boolean, dataRoots: readonly string[], profile: string,
    enabled: () => boolean, savedActive: SavedQuotaRefresh['active'] | undefined):
    Promise<{ snapshot: AntigravityQuotaSnapshot; accountId?: string }> {
    const active = await savedActive;
    if (!active) return { snapshot: await this.collectQuota(force, dataRoots, profile, enabled) };
    // The named read rejected an unverified summary. Do not retry the same hub as the profile.
    if (active.source !== 'local-hub' || !active.observedAt) return { snapshot: unavailable };
    return {
      accountId: active.accountId,
      snapshot: {
        provider: this.provider, status: 'available', observedAt: active.observedAt,
        windows: active.windows.filter((window): window is AntigravityQuotaWindow => window.pool !== undefined),
      },
    };
  }

  private async collectQuota(force: boolean, dataRoots: readonly string[], profile: string,
    enabled: () => boolean): Promise<AntigravityQuotaSnapshot> {
    const { clock = Date.now } = this.options;
    const hub = await this.source.discover(dataRoots);
    if (!enabled()) return disabled;
    const home = this.options.home ?? agentDeckHome();
    const file = quotaSnapshotPath(home, this.provider, profile, defaultQuotaAccount);
    const cache = new SharedQuotaCache(file, parseAntigravitySnapshot, {
      busySnapshot: unavailable, clock, waitMs: (hub ? antigravityRequestTimeoutMs : antigravityCliTimeoutMs) + 500,
    });
    const read = async (fetchSummary: () => Promise<AntigravityQuotaSnapshot>) => {
      if (!enabled()) return;
      try {
        const reading = await fetchSummary();
        if (enabled()) {
          await this.observations.recordObservation(reading, profile);
          return { snapshot: reading };
        }
      } catch {
        if (enabled()) return { snapshot: unavailable };
      }
    };
    const maxAge = force ? manualRefreshFloorMs : refreshIntervalMs;
    let snapshot = hub ? await cache.load(maxAge, () => read(async () => normalizeAntigravityQuota(await this.source.readQuotaSummary(hub), clock())),
      hash(json([home, hub.pid, hub.port, hub.token]))) : unavailable;
    if (snapshot.status !== 'available' && enabled() &&
        (this.options.cliFallback?.() ?? (process.env.AGENTDECK_ANTIGRAVITY_CLI === '1'))) {
      const cli = this.options.cli ?? new AntigravityCliQuotaSource();
      const binary = await cli.findBinary();
      if (binary) {
        snapshot = await cache.load(force ? manualRefreshFloorMs : 300_000,
          () => read(async () => normalizeAntigravityCliQuota(await cli.readUsage(binary), clock())), hash(json([home, 'agy', binary])));
      }
    }
    if (!enabled()) return disabled;
    if (snapshot.status === 'available') {
      await this.observations.scheduleResets(snapshot, profile);
    }
    return snapshot;
  }
}
