import { AntigravityQuotaPool, AntigravityQuotaSnapshot, AntigravityQuotaWindow } from '../../shared/quotas';
import { zonedIsoTimestamp } from '../../shared/validation';
import { object } from '../files';
import { AntigravityHubAccount, antigravityIdentity } from '../sources/antigravity-hub';

const unavailable: AntigravityQuotaSnapshot = { provider: 'antigravity', status: 'unavailable' };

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
        usedPercent: Math.round((1 - left) * 1000) / 10, resetsAt: zonedIsoTimestamp(bucket.resetTime) ?? null });
    }
  }
  return quotaSnapshot(windows, new Date(now).toISOString());
}

export function normalizeVerifiedAntigravityQuota(payload: unknown, account: AntigravityHubAccount,
  now: number): AntigravityQuotaSnapshot {
  const snapshot = normalizeAntigravityQuota(payload, now);
  if (snapshot.status !== 'available') return snapshot;
  const response = object(object(payload)?.response);
  if (response?.email !== undefined) return antigravityIdentity(response.email) === account.identity ? snapshot : unavailable;

  // Some hubs omit the summary's owner. Check each reported pool against the signed-in
  // account's model limits because a hub can temporarily serve its previous summary.
  // An untouched pool can report 0% used with resetsAt: null; accept it as long as it
  // does not contradict the account's model evidence and at least one pool matches.
  const pools = [...new Set(snapshot.windows.map(window => window.pool))];
  let positiveMatches = 0;
  for (const pool of pools) {
    const poolWindows = snapshot.windows.filter(window => window.pool === pool);
    const poolEvidence = account.quotaEvidence.filter(evidence => quotaPool(evidence.model) === pool);
    const matched = poolEvidence.some(evidence => poolWindows.some(window => {
      if (!window.resetsAt) return false;
      const observedReset = Date.parse(evidence.resetsAt);
      const delta = window.usedPercent - (1 - evidence.remaining) * 100;
      // RetrieveUserQuotaSummary uses forceRefresh while GetUserStatus can lag slightly during an active turn.
      return Math.abs(Date.parse(window.resetsAt) - observedReset) <= 3000 && delta >= -0.5 && delta <= 5;
    }));
    if (matched) {
      positiveMatches++;
      continue;
    }
    const untouched = poolWindows.every(window => window.usedPercent === 0 && window.resetsAt === null);
    if (!untouched || poolEvidence.some(evidence => evidence.remaining < 0.995)) return unavailable;
  }
  return positiveMatches > 0 ? snapshot : unavailable;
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

export function parseAntigravitySnapshot(raw: unknown): AntigravityQuotaSnapshot | undefined {
  const value = object(raw);
  if (value?.provider !== 'antigravity') return;
  if (value.status === 'unavailable') return unavailable;
  const observedAt = zonedIsoTimestamp(value.observedAt);
  if (value.status !== 'available' || !observedAt || !Array.isArray(value.windows) || value.windows.length > 4) return;
  const windows: AntigravityQuotaWindow[] = [];
  for (const entry of value.windows) {
    const window = object(entry);
    if (!window) return;
    const { pool, kind, durationMinutes, usedPercent } = window;
    const expectedDuration = kind === 'primary' ? 300 : 10_080;
    const resetsAt = window.resetsAt === null ? null : zonedIsoTimestamp(window.resetsAt);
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
