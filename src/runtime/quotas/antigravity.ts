import { AntigravityQuotaSnapshot, AntigravityQuotaWindow, QuotaSample } from '../../shared/quotas';
import { AntigravityAccountVault } from '../accounts/antigravity';
import { hash, json } from '../files';
import { agentDeckHome, antigravityHomes, antigravityTranscriptHomes } from '../paths';
import { QuotaHistory } from '../quota-history';
import { checkLowQuota } from '../quota-low';
import { startQuotaResetWatcher } from '../quota-reset-watcher';
import { rememberQuotaResets } from '../quota-resets';
import { defaultQuotaAccount, quotaSnapshotPath } from '../quota-scope';
import { AntigravityHubSource, antigravityRequestTimeoutMs, readAntigravityContext } from '../sources/antigravity-source';
import { AntigravityCliQuotaSource, antigravityCliTimeoutMs } from '../sources/antigravity-cli';
import { normalizeAntigravityCliQuota, normalizeAntigravityQuota, parseAntigravitySnapshot } from './antigravity-format';
import { AntigravitySavedQuotas } from './antigravity-saved';
import { SavedQuotaRefresh } from './saved-accounts';
import { SharedQuotaCache } from './shared-cache';

export { normalizeAntigravityCliQuota, normalizeAntigravityQuota } from './antigravity-format';

const refreshIntervalMs = 120_000;
const manualRefreshFloorMs = 15_000;
const unavailable: AntigravityQuotaSnapshot = { provider: 'antigravity', status: 'unavailable' };
const disabled: AntigravityQuotaSnapshot = { ...unavailable, disabled: true };

interface AntigravityCollectorOptions {
  home?: string;
  roots?: () => readonly string[];
  contextRoots?: () => readonly string[];
  source?: AntigravityHubSource;
  cli?: AntigravityCliQuotaSource;
  cliFallback?: () => boolean;
  clock?: () => number;
  enabled?: () => boolean;
  vault?: AntigravityAccountVault;
}

export class AntigravityQuotaCollector {
  readonly provider = 'antigravity';
  readonly saved: AntigravitySavedQuotas;
  private readonly source: AntigravityHubSource;
  private readonly historyProfiles = new WeakMap<AntigravityQuotaSnapshot, { profile: string; accountId?: string }>();

  constructor(private readonly options: AntigravityCollectorOptions = {}) {
    const { roots = antigravityHomes, home = agentDeckHome(), enabled = () => true, clock } = options;
    this.source = options.source ?? new AntigravityHubSource();
    const vault = options.vault ?? new AntigravityAccountVault(home, undefined, roots, this.source, enabled);
    this.saved = new AntigravitySavedQuotas(home, roots, this.source, vault, enabled, clock);
  }

  async collect(force = false, savedActive?: SavedQuotaRefresh['active']): Promise<AntigravityQuotaSnapshot> {
    const { roots = antigravityHomes, contextRoots, enabled = () => true } = this.options;
    if (!enabled()) return disabled;
    const dataRoots = roots();
    const transcripts = contextRoots?.() ?? (this.options.roots ? dataRoots : antigravityTranscriptHomes());
    const profile = json(dataRoots);
    const [quota, context] = await Promise.all([
      this.collectProfileQuota(force, dataRoots, profile, enabled, savedActive),
      readAntigravityContext(transcripts),
    ]);
    const { snapshot, accountId } = quota;
    if (!enabled()) return disabled;
    if (snapshot.status !== 'available') {
      return context ? { provider: this.provider, status: 'available', observedAt: context.active.observedAt, windows: [], context } : snapshot;
    }
    const combined = context ? { ...snapshot, context } : snapshot;
    this.historyProfiles.set(combined, { profile, ...(accountId && { accountId }) });
    return combined;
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
          await new QuotaHistory(home, clock).record(reading, profile).catch(() => undefined);
          await checkLowQuota(reading, profile, home, defaultQuotaAccount, clock()).catch(() => undefined);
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
      await rememberQuotaResets(snapshot, profile, home, clock()).catch(() => undefined);
      await startQuotaResetWatcher(home).catch(() => undefined);
    }
    return snapshot;
  }

  async readHistory(snapshot: AntigravityQuotaSnapshot): Promise<QuotaSample[]> {
    const scope = this.historyProfiles.get(snapshot);
    if (!scope) return [];
    return new QuotaHistory(this.options.home ?? agentDeckHome(), this.options.clock).read(this.provider, scope.profile, scope.accountId);
  }
}
