import { UsageResetGrant, UsageResetGrantKind } from '../../shared/quotas';
import { providerUsageTimestamp as usageTimestamp } from '../../shared/validation';
import { object } from '../files';
import { providerRequestTimeoutMs, readHttpText, retryAfterDelay } from '../http';

export { providerUsageTimestamp as usageTimestamp } from '../../shared/validation';

const maxGrants = 32;
const grantKinds = new Set<UsageResetGrantKind>(['full', 'five-hour', 'weekly', 'fable', 'other']);

export interface UsageResponse {
  status: number;
  data?: unknown;
  transportRejected?: true;
  retryAfter?: string;
}

export async function fetchUsage(url: string, headers: Record<string, string>, request = fetch, signal?: AbortSignal): Promise<UsageResponse> {
  try {
    const response = await request(url, {
      method: 'GET', redirect: 'error', signal: signal ?? AbortSignal.timeout(providerRequestTimeoutMs),
      headers: { Accept: 'application/json', 'User-Agent': 'AgentDeck', ...headers },
    });
    const retryAfter = response.headers.get('retry-after');
    const result: UsageResponse = { status: response.status, ...(retryAfter && { retryAfter }) };
    if (!response.ok && response.status !== 403) {
      void response.body?.cancel().catch(() => undefined);
      return result;
    }
    const text = await readHttpText(response);
    if (text === undefined) return result;
    if (response.status === 403 && text.trim().toLowerCase() === 'request not allowed') return { ...result, transportRejected: true };
    return { ...result, data: JSON.parse(text) };
  } catch {
    return { status: 0 };
  }
}

export function usageRetryAt(response: UsageResponse, now: number): number | undefined {
  if (response.status !== 429) return;
  const delay = retryAfterDelay(response.retryAfter, now) ?? 0;
  return now + Math.min(24 * 60 * 60 * 1000, Math.max(60_000, delay));
}

export function usageGrant(kind: UsageResetGrantKind, expiration: unknown, count: unknown): UsageResetGrant | undefined {
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > 1000) return;
  const expiresAt = expiration == null ? null : usageTimestamp(expiration);
  if (expiresAt !== undefined) return { kind, expiresAt, count };
}

export function availableGrants(grants: UsageResetGrant[], now: number): UsageResetGrant[] {
  return grants.filter(grant => grant.expiresAt === null || Date.parse(grant.expiresAt) > now)
    .sort((a, b) => (a.expiresAt ?? '\uffff').localeCompare(b.expiresAt ?? '\uffff')).slice(0, maxGrants);
}

export function cachedGrants(input: unknown): UsageResetGrant[] {
  if (!Array.isArray(input)) return [];
  return input.slice(0, maxGrants).flatMap(raw => {
    const grant = object(raw);
    const kind = grant?.kind as UsageResetGrantKind;
    if (!grantKinds.has(kind)) return [];
    const parsed = usageGrant(kind, grant?.expiresAt, grant?.count);
    return parsed ? [parsed] : [];
  });
}
