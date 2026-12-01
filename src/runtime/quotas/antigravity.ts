import { AntigravityQuotaPool, AntigravityQuotaSnapshot, AntigravityQuotaWindow, QuotaSample } from '../../shared/quotas';
import { hash, json, object } from '../files';
import { agentDeckHome, antigravityHomes } from '../paths';
import { QuotaHistory } from '../quota-history';
import { checkLowQuota } from '../quota-low';
import { startQuotaResetWatcher } from '../quota-reset-watcher';
import { rememberQuotaResets } from '../quota-resets';
import { defaultQuotaAccount, quotaSnapshotPath } from '../quota-scope';
import { AntigravityHubSource, antigravityRequestTimeoutMs, readAntigravityContext } from '../sources/antigravity-source';
import { AntigravityCliQuotaSource, antigravityCliTimeoutMs } from '../sources/antigravity-cli';
import { SharedQuotaCache } from './shared-cache';

const refreshIntervalMs = 120_000;
const manualRefreshFloorMs = 15_000;
const unavailable: AntigravityQuotaSnapshot = { provider: 'antigravity', status: 'unavailable' };
const disabled: AntigravityQuotaSnapshot = { ...unavailable, disabled: true };

interface AntigravityCollectorOptions {
  home?: string;
  roots?: () => readonly string[];
  source?: AntigravityHubSource;
  cli?: AntigravityCliQuotaSource;
  cliFallback?: () => boolean;
  clock?: () => number;
  enabled?: () => boolean;
}

export class AntigravityQuotaCollector {
  readonly provider = 'antigravity';
  private readonly historyProfiles = new WeakMap<AntigravityQuotaSnapshot, string>();

  constructor(private readonly options: AntigravityCollectorOptions = {}) {}

  async collect(force = false): Promise<AntigravityQuotaSnapshot> {
    const { roots = antigravityHomes, enabled = () => true } = this.options;
    if (!enabled()) return disabled;
    const dataRoots = roots();
    const profile = json(dataRoots);
    const [snapshot, context] = await Promise.all([
      this.collectQuota(force, dataRoots, profile, enabled),
      readAntigravityContext(dataRoots),
    ]);
    if (!enabled()) return disabled;
    if (!context) {
      if (snapshot.status === 'available') this.historyProfiles.set(snapshot, profile);
      return snapshot;
    }
    if (snapshot.status !== 'available') {
      return { provider: this.provider, status: 'available', observedAt: context.active.observedAt, windows: [], context };
    }
    const combined = { ...snapshot, context };
    this.historyProfiles.set(combined, profile);
    return combined;
  }

  private async collectQuota(force: boolean, dataRoots: readonly string[], profile: string,
    enabled: () => boolean): Promise<AntigravityQuotaSnapshot> {
    const { source = new AntigravityHubSource(), clock = Date.now } = this.options;
    const hub = await source.discover(dataRoots);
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
    let snapshot = hub ? await cache.load(maxAge, () => read(async () => normalizeAntigravityQuota(await source.readQuotaSummary(hub), clock())),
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
    const profile = this.historyProfiles.get(snapshot);
    if (!profile) return [];
    return new QuotaHistory(this.options.home ?? agentDeckHome(), this.options.clock).read(this.provider, profile);
  }
}

export function normalizeAntigravityCliQuota(payload: unknown, now = Date.now()): AntigravityQuotaSnapshot {
  const record = object(payload);
  const groups = object(object(record?.command)?.data)?.groups;
  if (record?.status !== 'SUCCESS' || !Array.isArray(groups)) return unavailable;
  const snapshot = normalizeAntigravityQuota({ response: { groups: groups.map(raw => {
    const group = object(raw);
    return {
      displayName: group?.name,
      buckets: Array.isArray(group?.buckets) ? group.buckets.map(rawBucket => {
        const bucket = object(rawBucket);
        return { displayName: bucket?.name, window: bucket?.window, remainingFraction: bucket?.remaining_fraction,
          resetTime: bucket?.reset_time, disabled: bucket?.disabled };
      }) : [],
    };
  }) } }, now);
  return snapshot.status === 'available' ? { ...snapshot, source: 'cli' } : snapshot;
}

export function normalizeAntigravityQuota(payload: unknown, now = Date.now()): AntigravityQuotaSnapshot {
  const response = object(object(payload)?.response);
  if (!Array.isArray(response?.groups)) return unavailable;
  const windows: AntigravityQuotaWindow[] = [];
  for (const rawGroup of response.groups) {
    const group = object(rawGroup);
    const pool = quotaPool(group?.displayName);
    if (!pool || !Array.isArray(group?.buckets)) continue;
    for (const rawBucket of group.buckets) {
      const bucket = object(rawBucket);
      if (!bucket || bucket.disabled === true) continue;
      const durationMinutes = windowMinutes(bucket.window) ?? windowMinutes(bucket.displayName);
      const left = bucket.remainingFraction;
      if (!durationMinutes || typeof left !== 'number' || !Number.isFinite(left) || left < 0 || left > 1) continue;
      windows.push({ pool, kind: durationMinutes === 300 ? 'primary' : 'secondary', durationMinutes,
        usedPercent: Math.round((1 - left) * 1000) / 10, resetsAt: isoTime(bucket.resetTime) ?? null });
    }
  }
  return quotaSnapshot(windows, new Date(now).toISOString());
}

function quotaPool(name: unknown): AntigravityQuotaPool | undefined {
  if (typeof name !== 'string') return;
  const gemini = /\bgemini\b/i.test(name);
  const claudeOrGpt = /\b(?:claude|gpt)\b/i.test(name);
  if (gemini && !claudeOrGpt) return 'gemini';
  if (claudeOrGpt && !gemini) return 'claude-gpt';
}

function windowMinutes(value: unknown): 300 | 10_080 | undefined {
  if (typeof value !== 'string') return;
  if (value === '18000s' || /\b(?:five[ -]*hour|5[ -]*h(?:our)?s?)\b/i.test(value)) return 300;
  if (value === '604800s' || /\b(?:weekly|7[ -]*d(?:ay)?s?)\b/i.test(value)) return 10_080;
}

function isoTime(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return;
  const time = Date.parse(value);
  if (Number.isFinite(time)) return new Date(time).toISOString();
}

function quotaSnapshot(windows: AntigravityQuotaWindow[], observedAt: string): AntigravityQuotaSnapshot {
  const distinct = new Map<string, AntigravityQuotaWindow | null>();
  for (const window of windows) {
    const key = `${window.pool}:${window.kind}`;
    const previous = distinct.get(key);
    if (previous === undefined) distinct.set(key, window);
    else if (previous && (previous.usedPercent !== window.usedPercent || previous.resetsAt !== window.resetsAt)) distinct.set(key, null);
  }
  const readings = [...distinct.values()].filter(window => window !== null)
    .sort((left, right) => right.pool.localeCompare(left.pool) || left.kind.localeCompare(right.kind));
  return readings.length ? { provider: 'antigravity', status: 'available', observedAt, windows: readings } : unavailable;
}

function parseAntigravitySnapshot(raw: unknown): AntigravityQuotaSnapshot | undefined {
  const value = object(raw);
  if (value?.provider !== 'antigravity') return;
  if (value.status === 'unavailable') return unavailable;
  const observedAt = isoTime(value.observedAt);
  if (value.status !== 'available' || !observedAt || !Array.isArray(value.windows) || value.windows.length > 4) return;
  const windows: AntigravityQuotaWindow[] = [];
  for (const entry of value.windows) {
    const window = object(entry);
    if (!window) return;
    const { pool, kind, durationMinutes, usedPercent } = window;
    const expectedDuration = kind === 'primary' ? 300 : 10_080;
    const resetsAt = window.resetsAt === null ? null : isoTime(window.resetsAt);
    if ((pool !== 'gemini' && pool !== 'claude-gpt') ||
        (kind !== 'primary' && kind !== 'secondary') ||
        durationMinutes !== expectedDuration ||
        typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100 ||
        resetsAt === undefined) return;
    windows.push({ pool, kind, durationMinutes: expectedDuration, usedPercent, resetsAt });
  }
  const snapshot = quotaSnapshot(windows, observedAt);
  return snapshot.status === 'available' && value.source === 'cli' ? { ...snapshot, source: 'cli' } : snapshot;
}
