import { CopilotQuotaSnapshot } from '../../shared/quotas';
import { hash, object } from '../files';
import { agentDeckHome } from '../paths';
import { defaultQuotaAccount, quotaSnapshotPath } from '../quota-scope';
import { CopilotAuth } from './copilot-auth';
import { QuotaCollection, SharedQuotaCache } from './shared-cache';

const entitlementUrl = 'https://api.github.com/copilot_internal/user';
const regularTtlMs = 45_000;
const manualTtlMs = 500;
const requestTimeoutMs = 5000;
const maxRateLimitMs = 24 * 60 * 60 * 1000;
const unavailable: CopilotQuotaSnapshot = { provider: 'copilot', status: 'unavailable' };
const authRequired: CopilotQuotaSnapshot = { provider: 'copilot', status: 'auth-required' };
const disabled: CopilotQuotaSnapshot = { provider: 'copilot', status: 'unavailable', disabled: true };

interface CopilotCollectorOptions {
  auth?: CopilotAuth;
  request?: typeof fetch;
  clock?: () => number;
  enabled?: () => boolean;
  home?: string;
}

export class CopilotQuotaCollector {
  readonly provider = 'copilot';
  private readonly cache: SharedQuotaCache<CopilotQuotaSnapshot>;
  private readonly auth: CopilotAuth;
  private readonly request: typeof fetch;
  private readonly clock: () => number;
  private readonly enabled: () => boolean;
  private readonly home: string;

  constructor({ auth = new CopilotAuth(), request = fetch, clock = Date.now, enabled = () => true,
    home = agentDeckHome() }: CopilotCollectorOptions = {}) {
    this.auth = auth;
    this.request = request;
    this.clock = clock;
    this.enabled = enabled;
    this.home = home;
    this.cache = new SharedQuotaCache(quotaSnapshotPath(home, 'copilot', 'github.com', defaultQuotaAccount), parseCopilotSnapshot, {
      busySnapshot: unavailable, waitMs: requestTimeoutMs + 500, clock,
    });
  }

  async collect(force = false): Promise<CopilotQuotaSnapshot> {
    if (!this.enabled()) return disabled;
    const token = await this.auth.token();
    if (!this.enabled()) return disabled;
    if (!token) return authRequired;

    // Both clients must resolve a credential before reading its cache. A rotated or different token gets a separate slot.
    const scope = hash(`agentdeck:copilot-quota\0${this.home}\0${token}`);
    const snapshot = await this.cache.load(force ? manualTtlMs : regularTtlMs, async () => {
      if (!this.enabled()) return;
      const reading = await this.read(token);
      if (this.enabled()) return reading;
    }, scope);
    return this.enabled() ? snapshot : disabled;
  }

  private async read(token: string): Promise<QuotaCollection<CopilotQuotaSnapshot>> {
    try {
      // VS Code uses this entitlement endpoint. GitHub does not expose it as a stable public REST contract.
      const response = await this.request(entitlementUrl, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'User-Agent': 'AgentDeck' },
        redirect: 'error', signal: AbortSignal.timeout(requestTimeoutMs),
      });
      if (response.ok) return { snapshot: normalizeCopilotQuota(await readQuotaJson(response), this.clock()) };
      void response.body?.cancel().catch(() => undefined);
      const retryAfter = response.headers.get('retry-after');
      if (response.status === 429 || (response.status === 403 &&
          (retryAfter !== null || response.headers.get('x-ratelimit-remaining') === '0'))) {
        const now = this.clock();
        const retrySeconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter ?? '') - now;
        const resetDelay = Number(response.headers.get('x-ratelimit-reset')) * 1000 - now;
        const delay = Math.min(maxRateLimitMs, Math.max(regularTtlMs, Number.isFinite(retrySeconds) ? retrySeconds : 0,
          Number.isFinite(resetDelay) ? resetDelay : 0));
        return { snapshot: unavailable, retryAt: now + delay };
      }
      return { snapshot: response.status === 401 || response.status === 403 ? authRequired : unavailable };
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
  if (value.status !== 'available' || typeof value.observedAt !== 'string' || !Number.isFinite(Date.parse(value.observedAt)) ||
      !Array.isArray(value.windows) || value.windows.length !== 1) return;

  const window = object(value.windows[0]);
  const usedPercent = window?.usedPercent;
  if (window?.kind !== 'primary' || window.durationMinutes !== null || typeof usedPercent !== 'number' ||
      !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return;
  const resetsAt = quotaResetTime(window.resetsAt);
  if (resetsAt === null && window.resetsAt !== null) return;

  const premium = object(value.premium);
  const unit = premium?.unit;
  const limit = quotaNumber(premium?.limit);
  const used = premium?.used === null ? null : quotaNumber(premium?.used);
  if ((unit !== 'requests' && unit !== 'credits') || !limit || used === undefined || (used !== null && used > limit)) return;
  const resetDate = resetsAt === null ? quotaCalendarDate(premium?.resetDate) : undefined;
  return {
    provider: 'copilot', status: 'available', observedAt: new Date(value.observedAt).toISOString(),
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
  const remaining = quotaNumber(premium.quota_remaining) ?? quotaNumber(premium.remaining);
  const used = remaining === undefined ? null : Math.max(0, limit - remaining);
  const reportedLeft = quotaNumber(premium.percent_remaining);
  const usedPercent = reportedLeft !== undefined ? Math.max(0, 100 - reportedLeft) : used === null ? undefined : used / limit * 100;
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

function quotaResetTime(value: unknown): string | null {
  const time = typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value * 1000 :
    typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
  const date = new Date(time);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function quotaCalendarDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value) return value;
}

async function readQuotaJson(response: Response): Promise<unknown> {
  const maxBytes = 256 * 1024;
  const reader = response.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) return;
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}
