import { ClaudeQuotaSnapshot, QuotaWindow, UsageResetGrant, UsageResetGrantKind } from '../../shared/quotas';
import { normalizeClaudeStatusline, readClaudeQuotas } from '../claude-quotas';
import { hash, json, object } from '../files';
import { agentDeckHome, claudeHome } from '../paths';
import { QuotaHistory } from '../quota-history';
import { checkLowQuota } from '../quota-low';
import { startQuotaResetWatcher } from '../quota-reset-watcher';
import { rememberQuotaResets } from '../quota-resets';
import { defaultQuotaAccount, quotaSnapshotPath } from '../quota-scope';
import { claudeGrantUsageUrl, claudeUsageUrl, curlClaudeUsage, readClaudeCredentials } from './claude-transport';
import { validBearer } from '../../shared/validation';
import { UsageResponse, availableGrants, cachedGrants, fetchUsage, usageGrant, usageRetryAt, usageTimestamp } from './provider-usage';
import { ReadQuotaCredential, SavedQuotaReader, SavedQuotaReading, SavedQuotaRefresh } from './saved-accounts';
import { SharedQuotaCache } from './shared-cache';

const noUsage: ClaudeQuotaSnapshot = { provider: 'claude', status: 'no-data' };
const claudeAuthRequired: ClaudeQuotaSnapshot = { provider: 'claude', status: 'auth-required' };
const claudeUnavailable: ClaudeQuotaSnapshot = { provider: 'claude', status: 'unavailable' };

interface ClaudeUsageOptions {
  enabled?: () => boolean;
  request?: typeof fetch;
  curl?: typeof curlClaudeUsage;
  clock?: () => number;
  home?: string;
  profile?: string;
}

export class ClaudeQuotaCollector implements SavedQuotaReader {
  readonly provider = 'claude';

  constructor(private readonly options: ClaudeUsageOptions = {}) {}

  async collect(force = false, savedActive?: SavedQuotaRefresh['active']): Promise<ClaudeQuotaSnapshot> {
    const home = this.options.home ?? agentDeckHome();
    const profile = this.options.profile ?? claudeHome();
    const [local, remote] = await Promise.all([
      readClaudeQuotas(home, profile),
      this.readProfileUsage(force, home, profile, savedActive),
    ]);
    if (remote.status !== 'available' || !this.enabled()) return local;
    if (local.status !== 'available') return remote;
    const windows = remote.windows.concat(local.windows.filter(window => !remote.windows.some(row => row.kind === window.kind)));
    if (!remote.windows.length && !remote.resetGrants?.length) return local;
    return {
      ...remote, windows, observedAt: remote.windows.length ? remote.observedAt : local.observedAt,
      ...(local.context && { context: local.context }),
    };
  }

  private async readProfileUsage(force: boolean, home: string, profile: string,
    savedActive?: SavedQuotaRefresh['active']): Promise<ClaudeQuotaSnapshot> {
    if (!this.enabled()) return noUsage;
    const active = await savedActive;
    if (!active) return this.readUsage(force, home, profile);
    if (active.source !== 'oauth-api' || active.status !== 'available' || !active.observedAt) return noUsage;
    const snapshot = claudeUsageSnapshot(active.windows, active.resetGrants ?? [], active.observedAt);
    if (snapshot.status === 'available' && snapshot.windows.length && this.enabled()) {
      await this.recordProfileUsage(snapshot, home, profile);
    }
    return snapshot;
  }

  async readSaved(accountId: string, readCredential: ReadQuotaCredential, force: boolean): Promise<SavedQuotaReading> {
    const { request = fetch, curl = curlClaudeUsage, clock = Date.now, home = agentDeckHome(), profile = claudeHome() } = this.options;
    const file = quotaSnapshotPath(home, this.provider, json([profile, 'oauth-usage']), accountId);
    const cache = new SharedQuotaCache(file, parseCachedClaudeUsage, {
      busySnapshot: claudeUnavailable, clock, waitMs: 16_000, retainLastAvailable: true, retainAcrossScopes: true,
    });
    const enabled = () => this.enabled();
    if (!enabled()) return this.readCachedSavedUsage(cache);

    const source = 'oauth-api';
    const credential = await readCredential();
    if (!enabled()) return this.readCachedSavedUsage(cache);
    const signInHint = 'Sign in and import this Claude Code account again.';
    if (!credential || credential.authState === 'expired') {
      return { snapshot: claudeAuthRequired, source, hint: signInHint };
    }
    const scope = hash(json([home, credential.accessToken]));
    const snapshot = await cache.load(force ? 60_000 : 300_000, async () => {
      const result = await readUsageEndpoint(credential.accessToken, request, curl, enabled);
      if (!enabled()) return;
      if (result.status === 401 || result.status === 403) return { snapshot: claudeAuthRequired };
      const now = clock();
      if (result.status !== 200) {
        const retryAt = usageRetryAt(result, now);
        return { snapshot: claudeUnavailable, ...(retryAt && { retryAt }) };
      }
      return { snapshot: normalizeClaudeUsage(result.data, now) };
    }, scope);
    if (!enabled()) return this.readCachedSavedUsage(cache);
    if (snapshot.status === 'auth-required') return { snapshot, source, hint: signInHint };
    if (snapshot.status !== 'available') return { snapshot, source };
    return { snapshot: claudeUsageSnapshot(snapshot.windows, availableGrants(snapshot.resetGrants ?? [], clock()), snapshot.observedAt), source };
  }

  private async readCachedSavedUsage(cache: SharedQuotaCache<ClaudeQuotaSnapshot>): Promise<SavedQuotaReading> {
    const previous = await cache.readLatestAvailable();
    return {
      source: 'cached-inactive', hint: 'Enable Claude Code usage-limit reads for current account quotas.',
      snapshot: previous?.status === 'available' ? claudeUsageSnapshot(previous.windows, [], previous.observedAt) : noUsage,
    };
  }

  private async readUsage(force: boolean, home: string, profile: string): Promise<ClaudeQuotaSnapshot> {
    const { request = fetch, curl = curlClaudeUsage, clock = Date.now } = this.options;
    const enabled = () => this.enabled();
    if (!enabled()) return noUsage;
    const auth = object(object(await readClaudeCredentials(profile, { clock }))?.claudeAiOauth);
    const token = auth?.accessToken;
    const expiry = usageTimestamp(auth?.expiresAt);
    if (!enabled() || !validBearer(token) || (expiry && Date.parse(expiry) <= clock() + 60_000)) return noUsage;

    const scope = hash(json([home, token]));
    const file = quotaSnapshotPath(home, 'claude', json([profile, 'oauth-usage']), defaultQuotaAccount);
    const cache = new SharedQuotaCache(file, parseCachedClaudeUsage, { busySnapshot: noUsage, clock, waitMs: 16_000 });
    const snapshot = await cache.load(force ? 60_000 : 300_000, async () => {
      if (!enabled()) return;
      const result = await readUsageEndpoint(token, request, curl, enabled);
      if (!enabled()) return;
      const now = clock();
      const retryAt = usageRetryAt(result, now);
      if (result.status !== 200) return { snapshot: noUsage, ...(retryAt && { retryAt }) };
      const reading = normalizeClaudeUsage(result.data, now);
      if (reading.status === 'available' && reading.windows.length) {
        await this.recordProfileUsage(reading, home, profile);
        await checkLowQuota(reading, profile, home, defaultQuotaAccount, clock()).catch(() => undefined);
      }
      return { snapshot: reading };
    }, scope);
    if (!enabled() || snapshot.status !== 'available') return noUsage;
    if (snapshot.windows.length) {
      await this.scheduleProfileResets(snapshot, home, profile);
    }
    return claudeUsageSnapshot(snapshot.windows, availableGrants(snapshot.resetGrants ?? [], clock()), snapshot.observedAt);
  }

  private async recordProfileUsage(snapshot: ClaudeQuotaSnapshot, home: string, profile: string): Promise<void> {
    const clock = this.options.clock ?? Date.now;
    await new QuotaHistory(home, clock).record(snapshot, profile).catch(() => undefined);
  }

  private async scheduleProfileResets(snapshot: ClaudeQuotaSnapshot, home: string, profile: string): Promise<void> {
    const clock = this.options.clock ?? Date.now;
    await rememberQuotaResets(snapshot, profile, home, clock()).catch(() => undefined);
    await startQuotaResetWatcher(home).catch(() => undefined);
  }

  private enabled(): boolean {
    return this.options.enabled?.() ?? (process.env.AGENTDECK_CLAUDE_USAGE_LIMITS === '1');
  }
}

async function readUsageEndpoint(token: string, request: typeof fetch,
  curl: typeof curlClaudeUsage, enabled: () => boolean): Promise<UsageResponse> {
  const headers = { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' };
  const signal = AbortSignal.timeout(10_000);
  let useCurl = false;
  async function get(url: string): Promise<UsageResponse> {
    if (!enabled()) return { status: 0 };
    if (!useCurl) {
      const response = await fetchUsage(url, headers, request, signal);
      if (!response.transportRejected || !enabled()) return response;
      useCurl = true;
    }
    // Keep the method, endpoint, and account unchanged. Structured permission errors never reach this branch.
    return curl(url, { ...headers, Accept: 'application/json', 'User-Agent': 'AgentDeck' }, signal);
  }
  const result = await get(claudeGrantUsageUrl);
  return [400, 404, 422].includes(result.status) ? get(claudeUsageUrl) : result;
}

export function normalizeClaudeUsage(payload: unknown, now = Date.now()): ClaudeQuotaSnapshot {
  const body = object(payload);
  function statuslineLimit(input: unknown) {
    const limit = object(input);
    return { used_percentage: limit?.utilization, resets_at: usageTimestamp(limit?.resets_at) };
  }
  const reading = normalizeClaudeStatusline({ rate_limits: {
    five_hour: statuslineLimit(body?.five_hour), seven_day: statuslineLimit(body?.seven_day),
  } }, now);
  const program = object(body?.cedar_ember);
  const grants = program?.eligible === true && Array.isArray(program.grants) ? program.grants.flatMap(input => {
    const grant = object(input);
    if (!grant || grant.paused) return [];
    if (grant.starts_at != null) {
      const start = usageTimestamp(grant.starts_at);
      if (!start || Date.parse(start) > now) return [];
    }
    const kind = claudeGrantKind(grant);
    const parsed = usageGrant(kind, grant.ends_at, grant.resets_left);
    return parsed ? [parsed] : [];
  }) : [];
  return claudeUsageSnapshot(reading?.windows ?? [], availableGrants(grants, now), new Date(now).toISOString());
}

function claudeGrantKind(grant: Record<string, unknown>): UsageResetGrantKind {
  if (grant.gives_back_weekly === true) return 'fable';
  if (grant.type === 'session') return 'five-hour';
  if (grant.type === 'weekly' || grant.type === 'full') return grant.type;
  return 'other';
}

function claudeUsageSnapshot(windows: QuotaWindow[], grants: UsageResetGrant[], observedAt: string): ClaudeQuotaSnapshot {
  if (!windows.length && !grants.length) return noUsage;
  return { provider: 'claude', status: 'available', observedAt, windows, ...(grants.length > 0 && { resetGrants: grants }) };
}

function parseCachedClaudeUsage(input: unknown): ClaudeQuotaSnapshot | undefined {
  const body = object(input);
  if (body?.provider !== 'claude') return;
  if (body.status === 'no-data') return noUsage;
  if (body.status === 'auth-required') return claudeAuthRequired;
  if (body.status === 'unavailable') return claudeUnavailable;
  const observedAt = usageTimestamp(body.observedAt);
  if (body.status !== 'available' || !observedAt || !Array.isArray(body.windows)) return;
  const windows: QuotaWindow[] = [];
  for (const raw of body.windows.slice(0, 2)) {
    const window = object(raw);
    if ((window?.kind !== 'primary' && window?.kind !== 'secondary') ||
        typeof window.usedPercent !== 'number' || !(window.usedPercent >= 0 && window.usedPercent <= 100)) return;
    windows.push({
      kind: window.kind, usedPercent: window.usedPercent, durationMinutes: window.kind === 'primary' ? 300 : 10_080,
      resetsAt: usageTimestamp(window.resetsAt) ?? null,
    });
  }
  return claudeUsageSnapshot(windows, cachedGrants(body.resetGrants), observedAt);
}
