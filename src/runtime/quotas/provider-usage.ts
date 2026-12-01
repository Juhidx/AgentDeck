import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { UsageResetGrant, UsageResetGrantKind } from '../../shared/quotas';
import { object } from '../files';

export const usageResponseLimit = 256 * 1024;
export const usageRequestTimeoutMs = 5000;
const maxGrants = 32;
const grantKinds = new Set<UsageResetGrantKind>(['full', 'five-hour', 'weekly', 'fable', 'other']);

export interface UsageResponse {
  status: number;
  data?: unknown;
  transportRejected?: true;
  retryAfter?: string;
}

export async function readProviderJson(path: string): Promise<unknown> {
  try {
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size === 0 || info.size > usageResponseLimit) return;
      const buffer = Buffer.alloc(info.size);
      const { bytesRead } = await file.read(buffer);
      return JSON.parse(buffer.toString('utf8', 0, bytesRead));
    } finally {
      await file.close();
    }
  } catch {
    // Missing or unreadable local sign-in leaves local usage collection available.
  }
}

export function validBearer(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z\d._~+\/=-]{10,16384}$/i.test(value);
}

export async function fetchUsage(url: string, headers: Record<string, string>, request = fetch, signal?: AbortSignal): Promise<UsageResponse> {
  try {
    const response = await request(url, {
      method: 'GET', redirect: 'error', signal: signal ?? AbortSignal.timeout(usageRequestTimeoutMs),
      headers: { Accept: 'application/json', 'User-Agent': 'AgentDeck', ...headers },
    });
    const retryAfter = response.headers.get('retry-after');
    const result: UsageResponse = { status: response.status, ...(retryAfter && { retryAfter }) };
    if (!response.ok && response.status !== 403) {
      void response.body?.cancel().catch(() => undefined);
      return result;
    }
    const reader = response.body?.getReader();
    if (!reader) return result;
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > usageResponseLimit) return result;
        chunks.push(value);
      }
      const text = Buffer.concat(chunks).toString('utf8');
      if (response.status === 403 && text.trim().toLowerCase() === 'request not allowed') return { ...result, transportRejected: true };
      return { ...result, data: JSON.parse(text) };
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  } catch {
    return { status: 0 };
  }
}

export function usageRetryAt(response: UsageResponse, now: number): number | undefined {
  if (response.status !== 429) return;
  const header = response.retryAfter;
  const delay = header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header ?? '') - now;
  return now + Math.min(24 * 60 * 60 * 1000, Math.max(60_000, Number.isFinite(delay) ? delay : 0));
}

export function usageTimestamp(value: unknown): string | undefined {
  const numeric = typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : value;
  const millis = typeof numeric === 'number' && numeric > 0 ? (numeric < 1e12 ? numeric * 1000 : numeric) :
    typeof numeric === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(numeric) ? Date.parse(numeric) : NaN;
  const date = new Date(millis);
  if (Number.isFinite(date.getTime())) return date.toISOString();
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
