import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { AntigravityQuotaPool, QuotaResetWindow, UsageQuotaSnapshot, isAntigravityQuotaPool, quotaResetBucket, resetJitterMs, resetWindow } from '../shared/quotas';
import { errorCode, hash, json, object, RuntimeError, writeAtomically } from './files';
import { LockBusyError, withFileLock } from './locks';
import { agentDeckHome } from './paths';
import { defaultQuotaAccount, isQuotaAccountId } from './quota-scope';

export interface ScheduledQuotaReset {
  id: string;
  profile: string;
  accountId: string;
  provider: UsageQuotaSnapshot['provider'];
  window: QuotaResetWindow;
  pool?: AntigravityQuotaPool;
  resetsAt: number;
  observedAt: number;
  handled: boolean;
}

export const resetCatchUpMs = 30 * 60 * 1000;
const scheduleRetention = 8 * 24 * 60 * 60 * 1000;
const maxSchedules = 100;

function schedulePath(home: string): string {
  return join(home, 'quota-resets.json');
}

export async function readQuotaResets(home = agentDeckHome()): Promise<ScheduledQuotaReset[]> {
  try {
    const state: unknown = JSON.parse(await readFile(schedulePath(home), 'utf8'));
    if (!Array.isArray(state)) throw new RuntimeError('The quota reset schedule has an invalid format.');
    return state.filter(isScheduledReset).slice(0, maxSchedules).map(entry => ({
      ...entry, provider: entry.provider ?? 'codex', accountId: entry.accountId ?? defaultQuotaAccount,
    }));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
}

function isScheduledReset(value: unknown): value is Omit<ScheduledQuotaReset, 'provider' | 'accountId'> & Partial<Pick<ScheduledQuotaReset, 'provider' | 'accountId'>> {
  const entry = object(value);
  return !!entry && typeof entry.id === 'string' && typeof entry.profile === 'string' &&
    (entry.accountId === undefined || isQuotaAccountId(entry.accountId)) &&
    (entry.provider === undefined || entry.provider === 'codex' || entry.provider === 'claude' || entry.provider === 'antigravity') &&
    (entry.provider === 'antigravity' ? isAntigravityQuotaPool(entry.pool) : entry.pool === undefined) &&
    (entry.window === 'five-hour' || entry.window === 'weekly') && typeof entry.handled === 'boolean' &&
    typeof entry.resetsAt === 'number' && Number.isFinite(entry.resetsAt) &&
    typeof entry.observedAt === 'number' && Number.isFinite(entry.observedAt);
}

export async function rememberQuotaResets(snapshot: UsageQuotaSnapshot, providerHome: string, home = agentDeckHome(), now = Date.now(), accountId = defaultQuotaAccount): Promise<void> {
  if (snapshot.status !== 'available') return;
  if (!isQuotaAccountId(accountId)) throw new RuntimeError('Invalid quota account ID.');
  const observedAt = Date.parse(snapshot.observedAt);
  if (!Number.isFinite(observedAt)) return;
  const provider = snapshot.provider;
  const profile = hash(providerHome);
  const observations: ScheduledQuotaReset[] = [];
  for (const reading of snapshot.windows) {
    const window = resetWindow(reading.durationMinutes);
    if (!window || !reading.resetsAt) continue;
    const resetsAt = Date.parse(reading.resetsAt);
    if (!Number.isFinite(resetsAt) || resetsAt <= now || resetsAt <= observedAt || resetsAt - now > scheduleRetention) continue;
    const scope = accountId === defaultQuotaAccount ? [provider, profile] : [provider, profile, accountId];
    const pool = reading.pool;
    const id = `quota-${hash(json([...scope, window, ...(pool ? [pool] : []), quotaResetBucket(resetsAt)]))}`;
    observations.push({ id, provider, profile, accountId, window, ...(pool && { pool }), resetsAt, observedAt, handled: false });
  }
  if (!observations.length) return;

  const existing = await readQuotaResets(home);
  if (observations.every(value => existing.some(entry => entry.id === value.id && entry.observedAt >= value.observedAt))) return;
  await editSchedule(home, entries => {
    for (const next of observations) {
      const sameScope = (entry: ScheduledQuotaReset) => entry.provider === provider && entry.profile === profile &&
        entry.accountId === accountId && entry.window === next.window && entry.pool === next.pool;
      const scope = entries.filter(sameScope);
      if (scope.some(entry => entry.observedAt > next.observedAt)) continue;
      // Reuse the persisted ID, including old exact-timestamp IDs already in alert history.
      const same = scope.find(entry => entry.id === next.id || quotaResetBucket(entry.resetsAt) === quotaResetBucket(next.resetsAt)) ??
        scope.find(entry => Math.abs(entry.resetsAt - next.resetsAt) <= resetJitterMs);
      if (same) {
        if (!same.handled && next.observedAt > same.observedAt) same.resetsAt = next.resetsAt;
        same.observedAt = Math.max(same.observedAt, next.observedAt);
        entries = entries.filter(entry => entry === same || !sameScope(entry) || entry.resetsAt <= now);
        continue;
      }
      // Replace a future deadline with a newer report. Keep due deadlines through the catch-up window.
      entries = entries.filter(entry => !sameScope(entry) || entry.resetsAt <= now);
      entries.push(next);
    }
    return entries.filter(entry => entry.resetsAt >= now - scheduleRetention)
      .sort((left, right) => right.observedAt - left.observedAt).slice(0, maxSchedules);
  });
}

export async function markQuotaResetHandled(id: string, home: string): Promise<void> {
  await editSchedule(home, entries => {
    const event = entries.find(entry => entry.id === id);
    if (event) event.handled = true;
    return entries;
  });
}

async function editSchedule(home: string, update: (entries: ScheduledQuotaReset[]) => ScheduledQuotaReset[]): Promise<void> {
  const path = schedulePath(home);
  for (let attempt = 0; ; attempt++) {
    try {
      await withFileLock(`${path}.lock`, async () => {
        const entries = await readQuotaResets(home);
        const before = json(entries);
        const after = json(update(entries));
        if (before !== after) await writeAtomically(path, after);
      });
      return;
    } catch (error) {
      if (!(error instanceof LockBusyError) || attempt >= 5) throw error;
      await setTimeout(20 + attempt * 10);
    }
  }
}
