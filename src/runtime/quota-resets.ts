import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { AntigravityQuotaPool, QuotaResetWindow, QuotaWindow, UsageQuotaSnapshot, isAntigravityQuotaPool,
  quotaResetBucket, resetWindow, sameQuotaReset } from '../shared/quotas';
import { accountLabel } from './accounts/index-store';
import { errorCode, hash, json, object, RuntimeError, writeAtomically } from './files';
import { LockBusyError, withFileLock } from './locks';
import { agentDeckHome } from './paths';
import { defaultQuotaAccount, isQuotaAccountId } from './quota-scope';

export interface ScheduledQuotaReset {
  id: string;
  profile: string;
  accountId: string;
  accountLabel?: string;
  mirrorsProfile?: true;
  provider: UsageQuotaSnapshot['provider'];
  window: QuotaResetWindow;
  pool?: AntigravityQuotaPool;
  resetsAt: number;
  observedAt: number;
  handled: boolean;
}

export interface ScopedQuotaResetReading {
  provider: UsageQuotaSnapshot['provider'];
  observedAt: string;
  windows: readonly QuotaWindow[];
  accountId?: string;
  accountLabel?: string;
  mirrorsProfile?: boolean;
}

export const resetCatchUpMs = 30 * 60 * 1000;
const scheduleRetention = 8 * 24 * 60 * 60 * 1000;
// Keep both pending windows for up to 1,024 saved accounts per provider, plus handled deadlines.
const maxSchedules = 8192;

function schedulePath(home: string): string {
  return join(home, 'quota-resets.json');
}

export async function readQuotaResets(home = agentDeckHome()): Promise<ScheduledQuotaReset[]> {
  try {
    const state: unknown = JSON.parse(await readFile(schedulePath(home), 'utf8'));
    if (!Array.isArray(state)) throw new RuntimeError('The quota reset schedule has an invalid format.');
    return state.filter(isScheduledReset).slice(0, maxSchedules).map(({ accountLabel, mirrorsProfile, ...entry }) => {
      const accountId = entry.accountId ?? defaultQuotaAccount;
      const label = accountId !== defaultQuotaAccount ? displayLabel(accountLabel) : undefined;
      return {
        ...entry, provider: entry.provider ?? 'codex', accountId, ...(label && { accountLabel: label }),
        ...(accountId !== defaultQuotaAccount && mirrorsProfile === true && { mirrorsProfile: true as const }),
      };
    });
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

export async function rememberQuotaResets(snapshot: UsageQuotaSnapshot, providerHome: string, home = agentDeckHome(),
  now = Date.now(), accountId = defaultQuotaAccount): Promise<void> {
  if (snapshot.status !== 'available') return;
  await rememberQuotaResetReadings([{ ...snapshot, accountId }], providerHome, home, now);
}

export async function rememberQuotaResetReadings(readings: readonly ScopedQuotaResetReading[], providerHome: string,
  home = agentDeckHome(), now = Date.now()): Promise<void> {
  const profile = hash(providerHome);
  const observations: ScheduledQuotaReset[] = [];
  for (const reading of readings) {
    const { provider, accountId = defaultQuotaAccount } = reading;
    if (!isQuotaAccountId(accountId)) throw new RuntimeError('Invalid quota account ID.');
    const observedAt = Date.parse(reading.observedAt);
    if (!Number.isFinite(observedAt) || observedAt > now) continue;
    const scope = accountId === defaultQuotaAccount ? [provider, profile] : [provider, profile, accountId];
    const label = accountId !== defaultQuotaAccount ? displayLabel(reading.accountLabel) : undefined;
    for (const quota of reading.windows) {
      const window = resetWindow(quota.durationMinutes);
      if (!window || !quota.resetsAt) continue;
      const resetsAt = Date.parse(quota.resetsAt);
      if (!Number.isFinite(resetsAt) || resetsAt <= now || resetsAt <= observedAt || resetsAt - now > scheduleRetention) continue;
      const pool = quota.pool;
      const id = `quota-${hash(json([...scope, window, ...(pool ? [pool] : []), quotaResetBucket(resetsAt)]))}`;
      observations.push({
        id, provider, profile, accountId, window, ...(pool && { pool }), resetsAt, observedAt, handled: false,
        ...(label && { accountLabel: label }),
        ...(accountId !== defaultQuotaAccount && reading.mirrorsProfile && { mirrorsProfile: true }),
      });
    }
  }
  if (!observations.length) return;

  const existing = await readQuotaResets(home);
  if (observations.every(next => alreadyScheduled(existing, next))) return;
  await editSchedule(home, entries => {
    for (const next of observations) entries = mergeDeadline(entries, next, now);
    return entries.filter(entry => entry.resetsAt >= now - (entry.handled ? scheduleRetention : resetCatchUpMs))
      .sort((left, right) => Number(left.handled) - Number(right.handled) || right.observedAt - left.observedAt)
      .slice(0, maxSchedules);
  });
}

function alreadyScheduled(entries: ScheduledQuotaReset[], next: ScheduledQuotaReset): boolean {
  if (isMirroredProfileDeadline(entries, next)) return true;
  const same = entries.find(entry => sameAccountWindow(entry, next) && entry.observedAt >= next.observedAt &&
    matchesDeadline(entry, next) && (!next.accountLabel || entry.accountLabel === next.accountLabel) &&
    (!next.mirrorsProfile || entry.mirrorsProfile));
  return !!same && !entries.some(entry => isProfileAlias(entry, next));
}

function mergeDeadline(entries: ScheduledQuotaReset[], next: ScheduledQuotaReset, now: number): ScheduledQuotaReset[] {
  if (isMirroredProfileDeadline(entries, next)) return entries;
  const scope = entries.filter(entry => sameAccountWindow(entry, next));
  if (scope.some(entry => entry.observedAt > next.observedAt)) return entries;
  const matches = scope.filter(entry => matchesDeadline(entry, next));
  if (next.mirrorsProfile) matches.push(...entries.filter(entry => isProfileAlias(entry, next)));
  // Keep the ID of an alert that has been handled or may already be in the watcher's due list.
  const kept = matches.find(entry => entry.handled) ?? matches.find(entry => entry.resetsAt <= now) ?? matches[0] ?? next;
  const adoptingProfile = kept.accountId !== next.accountId;
  kept.accountId = next.accountId;
  if (next.accountLabel) kept.accountLabel = next.accountLabel;
  if (next.mirrorsProfile || matches.some(entry => entry.mirrorsProfile)) kept.mirrorsProfile = true;
  if (!kept.handled && (adoptingProfile || next.observedAt > kept.observedAt)) kept.resetsAt = next.resetsAt;
  kept.observedAt = adoptingProfile ? next.observedAt : Math.max(kept.observedAt, next.observedAt);
  return [...entries.filter(entry => !matches.includes(entry) && (!sameAccountWindow(entry, next) || entry.resetsAt <= now)), kept];
}

function sameWindow(left: ScheduledQuotaReset, right: ScheduledQuotaReset): boolean {
  return left.provider === right.provider && left.profile === right.profile && left.window === right.window && left.pool === right.pool;
}

function sameAccountWindow(left: ScheduledQuotaReset, right: ScheduledQuotaReset): boolean {
  return left.accountId === right.accountId && sameWindow(left, right);
}

function matchesDeadline(left: ScheduledQuotaReset, right: ScheduledQuotaReset): boolean {
  return left.id === right.id || sameQuotaReset(left.resetsAt, right.resetsAt);
}

function isProfileAlias(entry: ScheduledQuotaReset, named: ScheduledQuotaReset): boolean {
  return !!named.mirrorsProfile && entry.accountId === defaultQuotaAccount && sameWindow(entry, named) && matchesDeadline(entry, named);
}

function isMirroredProfileDeadline(entries: ScheduledQuotaReset[], next: ScheduledQuotaReset): boolean {
  return next.accountId === defaultQuotaAccount && entries.some(entry =>
    entry.mirrorsProfile && sameWindow(entry, next) && matchesDeadline(entry, next));
}

function displayLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    return accountLabel(value);
  } catch {
    // Keep valid deadlines even if older local data contains an invalid label.
  }
}

export async function handleDueQuotaReset(id: string, home: string, now: number,
  deliver: (entry: ScheduledQuotaReset) => Promise<void>): Promise<void> {
  await editSchedule(home, async entries => {
    // A named-account reading can replace a pending profile entry while the watcher is running.
    const current = entries.find(entry => entry.id === id && !entry.handled && entry.resetsAt <= now);
    if (!current) return entries;
    if (current.resetsAt >= now - resetCatchUpMs) await deliver(current);
    current.handled = true;
    return entries;
  });
}

async function editSchedule(home: string,
  update: (entries: ScheduledQuotaReset[]) => ScheduledQuotaReset[] | Promise<ScheduledQuotaReset[]>): Promise<void> {
  const path = schedulePath(home);
  for (let attempt = 0; ; attempt++) {
    try {
      await withFileLock(`${path}.lock`, async () => {
        const entries = await readQuotaResets(home);
        const before = json(entries);
        const after = json(await update(entries));
        if (before !== after) await writeAtomically(path, after);
      });
      return;
    } catch (error) {
      if (!(error instanceof LockBusyError) || attempt >= 5) throw error;
      await setTimeout(20 + attempt * 10);
    }
  }
}
