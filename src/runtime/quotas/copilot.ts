import { CopilotQuotaSnapshot } from '../../shared/quotas';
import { hash, object } from '../files';
import { CopilotAuth } from './copilot-auth';

const entitlementUrl = 'https://api.github.com/copilot_internal/user';
const regularTtlMs = 45_000;
const manualTtlMs = 500;
const unavailable: CopilotQuotaSnapshot = { provider: 'copilot', status: 'unavailable' };
const authRequired: CopilotQuotaSnapshot = { provider: 'copilot', status: 'auth-required' };
const disabled: CopilotQuotaSnapshot = { provider: 'copilot', status: 'unavailable', disabled: true };

interface CopilotCollectorOptions {
  auth?: CopilotAuth;
  request?: typeof fetch;
  clock?: () => number;
  enabled?: () => boolean;
}

export class CopilotQuotaCollector {
  readonly provider = 'copilot';
  private cache: { identity: string; checkedAt: number; snapshot: CopilotQuotaSnapshot } | undefined;
  private retryAt = 0;
  private readonly auth: CopilotAuth;
  private readonly request: typeof fetch;
  private readonly clock: () => number;
  private readonly enabled: () => boolean;

  constructor({ auth = new CopilotAuth(), request = fetch, clock = Date.now, enabled = () => true }: CopilotCollectorOptions = {}) {
    this.auth = auth;
    this.request = request;
    this.clock = clock;
    this.enabled = enabled;
  }

  async collect(force = false): Promise<CopilotQuotaSnapshot> {
    if (!this.enabled()) {
      this.cache = undefined;
      return disabled;
    }
    const token = await this.auth.token();
    if (!this.enabled()) return disabled;
    if (!token) {
      this.cache = undefined;
      return authRequired;
    }
    const identity = hash(token);
    const now = this.clock();
    if (this.retryAt > now) return unavailable;
    if (this.cache?.identity === identity && now - this.cache.checkedAt >= 0 &&
        now - this.cache.checkedAt < (force ? manualTtlMs : regularTtlMs) && !crossedReset(this.cache, now)) {
      return this.cache.snapshot;
    }
    const snapshot = await this.read(token);
    if (!this.enabled()) return disabled;
    this.cache = { identity, checkedAt: this.clock(), snapshot };
    return snapshot;
  }

  private async read(token: string): Promise<CopilotQuotaSnapshot> {
    try {
      // VS Code uses this entitlement endpoint. GitHub does not expose it as a stable public REST contract.
      const response = await this.request(entitlementUrl, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'User-Agent': 'AgentDeck' },
        redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      if (response.ok) return normalizeCopilotQuota(await readQuotaJson(response), this.clock());
      void response.body?.cancel().catch(() => undefined);
      const retryAfter = response.headers.get('retry-after');
      if (response.status === 429 || (response.status === 403 &&
          (retryAfter !== null || response.headers.get('x-ratelimit-remaining') === '0'))) {
        const now = this.clock();
        const retrySeconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter ?? '') - now;
        const resetDelay = Number(response.headers.get('x-ratelimit-reset')) * 1000 - now;
        this.retryAt = now + Math.max(regularTtlMs, Number.isFinite(retrySeconds) ? retrySeconds : 0,
          Number.isFinite(resetDelay) ? resetDelay : 0);
        return unavailable;
      }
      return response.status === 401 || response.status === 403 ? authRequired : unavailable;
    } catch {
      return unavailable;
    }
  }
}

function crossedReset(cache: { checkedAt: number; snapshot: CopilotQuotaSnapshot }, now: number): boolean {
  if (cache.snapshot.status !== 'available') return false;
  return cache.snapshot.windows.some(window => {
    const reset = Date.parse(window.resetsAt ?? '');
    return reset > cache.checkedAt && reset <= now;
  });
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
