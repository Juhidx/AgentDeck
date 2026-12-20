import { CopilotQuotaSnapshot } from '../../shared/quotas';
import { isoFromMillis, isoTimestamp, percentage } from '../../shared/validation';
import { hash, object } from '../files';
import { providerRequestTimeoutMs, readHttpJson, retryAfterDelay } from '../http';
import { agentDeckHome } from '../paths';
import { defaultQuotaAccount, quotaSnapshotPath } from '../quota-scope';
import { QuotaCollector, QuotaCollectionOptions } from './base';
import { CopilotAuth } from './copilot-auth';
import { CopilotPremiumHistory } from './copilot-history';
import { QuotaCollection, SharedQuotaCache } from './shared-cache';

const entitlementUrl = 'https://api.github.com/copilot_internal/user';
const regularTtlMs = 45_000;
const manualTtlMs = 500;
const maxRateLimitMs = 24 * 60 * 60 * 1000;
const unavailable: CopilotQuotaSnapshot = { provider: 'copilot', status: 'unavailable' };
const authRequired: CopilotQuotaSnapshot = { provider: 'copilot', status: 'auth-required' };
const disabled: CopilotQuotaSnapshot = { provider: 'copilot', status: 'unavailable', disabled: true };

interface CopilotCollectorOptions extends QuotaCollectionOptions {
  auth?: CopilotAuth;
  request?: typeof fetch;
  enabled?: () => boolean;
  history?: Pick<CopilotPremiumHistory, 'record'>;
}

export class CopilotQuotaCollector extends QuotaCollector<'copilot'> {
  readonly provider = 'copilot';
  private readonly cache: SharedQuotaCache<CopilotQuotaSnapshot>;
  private readonly auth: CopilotAuth;
  private readonly request: typeof fetch | undefined;
  private readonly clock: () => number;
  private readonly enabled: () => boolean;
  private readonly home: string;
  private readonly history: Pick<CopilotPremiumHistory, 'record'>;

  constructor({ auth = new CopilotAuth(), request, clock = Date.now, enabled = () => true,
    home = agentDeckHome(), history = new CopilotPremiumHistory(home, clock) }: CopilotCollectorOptions = {}) {
    super({ home, clock });
    this.auth = auth;
    this.request = request;
    this.clock = clock;
    this.enabled = enabled;
    this.home = home;
    this.history = history;
    this.cache = new SharedQuotaCache(quotaSnapshotPath(home, 'copilot', 'github.com', defaultQuotaAccount), parseCopilotSnapshot, {
      busySnapshot: unavailable, waitMs: providerRequestTimeoutMs + 500, clock,
    });
  }

  override async collect(force = false): Promise<CopilotQuotaSnapshot> {
    if (!this.enabled()) return disabled;
    if (force) this.auth.invalidate();
    const token = await this.auth.token();
    if (!this.enabled()) return disabled;
    if (!token) return authRequired;

    // Both clients must resolve a credential before reading its cache. A rotated or different token gets a separate slot.
    const scope = hash(`agentdeck:copilot-quota\0${this.home}\0${token}`);
    const snapshot = await this.cache.load(force ? manualTtlMs : regularTtlMs, async () => {
      if (!this.enabled()) return;
      const reading = await this.read(token);
      if (!this.enabled()) return;
      await this.history.record(scope, reading.snapshot).catch(() => undefined);
      if (this.enabled()) return reading;
    }, scope);
    return this.enabled() ? snapshot : disabled;
  }

  private async read(token: string): Promise<QuotaCollection<CopilotQuotaSnapshot>> {
    try {
      // VS Code uses this entitlement endpoint. GitHub does not expose it as a stable public REST contract.
      const response = await (this.request ?? fetch)(entitlementUrl, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'User-Agent': 'AgentDeck' },
        redirect: 'error', signal: AbortSignal.timeout(providerRequestTimeoutMs),
      });
      if (response.ok) return { snapshot: normalizeCopilotQuota(await readHttpJson(response), this.clock()) };
      void response.body?.cancel().catch(() => undefined);
      const retryAfter = response.headers.get('retry-after');
      if (response.status === 429 || (response.status === 403 &&
          (retryAfter !== null || response.headers.get('x-ratelimit-remaining') === '0'))) {
        const now = this.clock();
        const retryDelay = retryAfterDelay(retryAfter, now) ?? 0;
        const resetDelay = Number(response.headers.get('x-ratelimit-reset')) * 1000 - now;
        const delay = Math.min(maxRateLimitMs, Math.max(regularTtlMs, retryDelay,
          Number.isFinite(resetDelay) ? resetDelay : 0));
        return { snapshot: unavailable, retryAt: now + delay };
      }
      if (response.status === 401 || response.status === 403) {
        this.auth.invalidate();
        return { snapshot: authRequired };
      }
      return { snapshot: unavailable };
    } catch {
      return { snapshot: unavailable };
    }
  }
}

function parseCopilotSnapshot(raw: unknown): CopilotQuotaSnapshot | undefined {
  const value = object(raw);
  if (value?.provider !== 'copilot') return;
  if (value.status === 'auth-required') return authRequired;
  if (value.status === 'unavailable') return unavailable;
  if (value.status !== 'available' || !Array.isArray(value.windows) || value.windows.length !== 1) return;
  const observedAt = isoTimestamp(value.observedAt);
  if (observedAt === undefined) return;

  const window = object(value.windows[0]);
  const usedPercent = window?.usedPercent;
  if (window?.kind !== 'primary' || window.durationMinutes !== null || !percentage(usedPercent)) return;
  const resetsAt = quotaResetTime(window.resetsAt);
  if (resetsAt === null && window.resetsAt !== null) return;

  const premium = object(value.premium);
  const unit = premium?.unit;
  const limit = quotaNumber(premium?.limit);
  const used = premium?.used === null ? null : quotaNumber(premium?.used);
  if ((unit !== 'requests' && unit !== 'credits') || !limit || used === undefined) return;
  const resetDate = resetsAt === null ? quotaCalendarDate(premium?.resetDate) : undefined;
  return {
    provider: 'copilot', status: 'available', observedAt,
    premium: { used, limit, unit, ...(resetDate && { resetDate }) },
    windows: [{ kind: 'primary', usedPercent, durationMinutes: null, resetsAt }],
  };
}

export function normalizeCopilotQuota(payload: unknown, now = Date.now()): CopilotQuotaSnapshot {
  const account = object(payload);
  const premium = object(object(account?.quota_snapshots)?.premium_interactions);
  if (!premium || account?.access_type_sku === 'no_access' || premium.unlimited === true) return unavailable;
  const limit = quotaNumber(premium.entitlement);
  if (!limit) return unavailable;
  const unit = account?.token_based_billing === true ? 'credits' : 'requests';
  // credits_used can represent an unmetered pool. Only the remaining balance shares the entitlement's basis.
  const remaining = signedQuotaNumber(premium.quota_remaining) ?? signedQuotaNumber(premium.remaining);
  const used = remaining === undefined ? null : Math.max(0, limit - remaining);
  const reportedLeft = signedQuotaNumber(premium.percent_remaining);
  const rawUsedPercent = reportedLeft !== undefined ? 100 - reportedLeft : used === null ? undefined : used / limit * 100;
  const usedPercent = rawUsedPercent === undefined ? undefined : Math.min(100, Math.max(0, rawUsedPercent));
  if (usedPercent === undefined) return unavailable;
  const resetsAt = quotaResetTime(premium.quota_reset_at) ?? quotaResetTime(account?.quota_reset_date_utc);
  const resetDate = resetsAt === null ? quotaCalendarDate(account?.quota_reset_date) : undefined;
  return {
    provider: 'copilot', status: 'available', observedAt: new Date(now).toISOString(),
    premium: { used, limit, unit, ...(resetDate && { resetDate }) },
    windows: [{ kind: 'primary', usedPercent, durationMinutes: null, resetsAt }],
  };
}

function quotaNumber(value: unknown): number | undefined {
  const numeric = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
  if (typeof numeric === 'number' && Number.isFinite(numeric) && numeric >= 0) return numeric;
}

function signedQuotaNumber(value: unknown): number | undefined {
  const numeric = typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
  if (typeof numeric === 'number' && Number.isFinite(numeric)) return numeric;
}

function quotaResetTime(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return isoFromMillis(value * 1000) ?? null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return isoTimestamp(value) ?? null;
  }
  return null;
}

function quotaCalendarDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  if (isoTimestamp(value)?.slice(0, 10) === value) return value;
}
