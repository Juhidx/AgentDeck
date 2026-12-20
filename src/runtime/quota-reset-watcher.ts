import { type FSWatcher, watch } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { queueDesktopAlert } from './alerts/desktop';
import { routeQuotaReset } from './alerts/router';
import { alertPath, readAlerts } from './alerts/store';
import { recordBackgroundFailure } from './background-diagnostics';
import { detachedCompanion } from './detached-companion';
import { errorCode } from './files';
import { installedRuntime } from './install';
import { lockIsHeld, LockBusyError, withFileLock } from './locks';
import { agentDeckHome } from './paths';
import { defaultQuotaAccount } from './quota-scope';
import { handleDueQuotaReset, readQuotaResets, resetCatchUpMs, type ScheduledQuotaReset } from './quota-resets';
import { FileReadCache } from './read-cache';

const leaseRenewMs = 45_000;
const maxRetryBackoffMs = 15_000;
const startCooldownMs = 15_000;
const retryableWatcherCodes = new Set(['EACCES', 'EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'EPERM']);
const resetAlertEnabledCache = new FileReadCache<boolean>(8);
const activeStartRequests = new Map<string, Promise<void>>();
const confirmedWatchers = new Map<string, number>();

interface QuotaResetWatcherDependencies {
  clock: () => number;
  wait: (ms: number) => Promise<void>;
  isEnabled: typeof resetAlertsEnabled;
  isLocked: typeof lockIsHeld;
  withLease: typeof withFileLock;
  currentRelease: (home: string) => Promise<string | null>;
  readSchedule: typeof readQuotaResets;
  processDue: typeof processDueQuotaResets;
  launcher: Pick<typeof detachedCompanion, 'launch'>;
}

class HomeChangeSignal {
  private readonly watchers: FSWatcher[] = [];
  private readonly waiters = new Set<() => void>();
  private generationValue = 0;

  constructor(home: string) {
    this.observe(home, new Set(['alerts.json', 'quota-resets.json']));
    this.observe(join(home, 'runtime'), new Set(['current.json']));
  }

  get generation(): number {
    return this.generationValue;
  }

  wait(ms: number, sinceGeneration: number): Promise<void> {
    if (this.generationValue !== sinceGeneration || ms <= 0) return Promise.resolve();
    return new Promise<void>(resolveWait => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(finish);
        resolveWait();
      };
      const timer = setTimeout(finish, ms);
      this.waiters.add(finish);
    });
  }

  close(): void {
    for (const watcher of this.watchers.splice(0)) {
      try { watcher.close(); } catch { /* ignore close errors */ }
    }
    for (const wake of [...this.waiters]) wake();
  }

  private observe(directory: string, targets: ReadonlySet<string>): void {
    try {
      const watcher = watch(directory, { persistent: false }, (_eventType, filename) => {
        if (filename !== null && filename !== undefined) {
          const name = process.platform === 'win32' ? filename.toString().toLowerCase() : filename.toString();
          if (!targets.has(name)) return;
        }
        this.notify();
      });
      watcher.on('error', () => {
        // Directory removal or platform watch failure falls back cleanly to lease-interval sleep.
      });
      this.watchers.push(watcher);
    } catch {
      // Missing directories or restricted environments fall back cleanly to lease-interval sleep.
    }
  }

  private notify(): void {
    this.generationValue++;
    for (const wake of [...this.waiters]) wake();
  }
}

export class QuotaResetWatcher {
  private readonly dependencies: QuotaResetWatcherDependencies;
  private readonly lockPath: string;
  private readonly useChangeSignal: boolean;

  constructor(private readonly home = agentDeckHome(), dependencies: Partial<QuotaResetWatcherDependencies> = {}) {
    this.lockPath = join(home, 'quota-reset-watcher.lock');
    this.useChangeSignal = dependencies.wait === undefined;
    const releaseCache = new FileReadCache<string | null>(2);
    const scheduleCache = new FileReadCache<ScheduledQuotaReset[]>(2);
    this.dependencies = {
      clock: Date.now,
      wait: delay,
      isEnabled: resetAlertsEnabled,
      isLocked: lockIsHeld,
      withLease: withFileLock,
      currentRelease: async targetHome =>
        (await releaseCache.read(join(targetHome, 'runtime', 'current.json'), async () => (await installedRuntime(targetHome))?.release ?? null)) ?? null,
      readSchedule: async (targetHome = agentDeckHome()) =>
        (await scheduleCache.read(join(targetHome, 'quota-resets.json'), () => readQuotaResets(targetHome))) ?? [],
      processDue: processDueQuotaResets,
      launcher: detachedCompanion,
      ...dependencies,
    };
  }

  async start(): Promise<void> {
    await this.startWithStatus();
  }

  async startWithStatus(): Promise<'active' | 'idle'> {
    const { clock, isEnabled, isLocked, readSchedule, launcher } = this.dependencies;
    try {
      if (!(await isEnabled(this.home))) return 'idle';
      if (await isLocked(this.lockPath, true)) return 'active';
      const cutoff = clock() - resetCatchUpMs;
      if (!(await readSchedule(this.home)).some(entry => !entry.handled && entry.resetsAt >= cutoff)) return 'idle';
      return (await launcher.launch(this.home, ['watch-quota-resets'])) ? 'active' : 'idle';
    } catch (error) {
      await recordBackgroundFailure({ component: 'quota-reset-watcher', phase: 'start' }, error, this.home);
      return 'idle';
    }
  }

  async watch(): Promise<void> {
    let acquiredWatcherLock = false;
    try {
      await this.dependencies.withLease(this.lockPath, renewLease => {
        acquiredWatcherLock = true;
        return this.watchUnderLease(renewLease);
      }, { verifyOwnerIdentity: true, sweepStaging: true, lease: true });
    } catch (error) {
      if (!acquiredWatcherLock && error instanceof LockBusyError) return;
      await recordBackgroundFailure({ component: 'quota-reset-watcher', phase: 'watch' }, error, this.home);
      throw error;
    }
    // An observation can arrive after the watcher decides to exit and before it releases the lock.
    await this.start();
  }

  private async watchUnderLease(renewLease: () => Promise<void>): Promise<void> {
    const { clock, wait, isEnabled, currentRelease, readSchedule, processDue } = this.dependencies;
    const changes = this.useChangeSignal ? new HomeChangeSignal(this.home) : undefined;
    let watchedRelease: string | null | undefined;
    let failures = 0;
    let renewAt = 0;
    const keepLease = async (): Promise<boolean> => {
      if (clock() < renewAt) return true;
      try {
        await renewLease();
        renewAt = clock() + leaseRenewMs;
        return true;
      } catch (error) {
        // A successor removes the old owner's heartbeat during recovery.
        if (errorCode(error) === 'ENOENT') return false;
        throw error;
      }
    };
    try {
      for (;;) {
        const observedGeneration = changes?.generation ?? 0;
        try {
          if (!(await keepLease())) return;
          if (!(await isEnabled(this.home))) return;
          const release = await currentRelease(this.home);
          if (watchedRelease === undefined) watchedRelease = release;
          if (release !== watchedRelease) return;

          const pending = (await readSchedule(this.home)).filter(entry => !entry.handled);
          if (!pending.length) return;
          const next = Math.min(...pending.map(entry => entry.resetsAt));
          const now = clock();
          if (next > now) {
            const remainingLease = Math.max(0, renewAt - now);
            const sleepMs = Math.min(next - now, remainingLease || leaseRenewMs);
            if (changes) await changes.wait(sleepMs, observedGeneration);
            else await wait(sleepMs);
          } else {
            await processDue(this.home, now, keepLease);
          }
          failures = 0;
        } catch (error) {
          if (!(error instanceof LockBusyError) && !retryableWatcherCodes.has(errorCode(error) ?? '')) throw error;
          if (++failures > 8) throw error;
          await wait(Math.min(250 * 2 ** (failures - 1), maxRetryBackoffMs));
        }
      }
    } finally {
      changes?.close();
    }
  }
}

function normalizedHomeKey(home: string): string {
  const absolute = resolve(home);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

export function clearQuotaResetWatcherStartCache(): void {
  confirmedWatchers.clear();
  activeStartRequests.clear();
}

export function startQuotaResetWatcher(home = agentDeckHome()): Promise<void> {
  const key = normalizedHomeKey(home);
  const confirmedAt = confirmedWatchers.get(key);
  if (confirmedAt !== undefined && Date.now() - confirmedAt < startCooldownMs) return Promise.resolve();
  const inFlight = activeStartRequests.get(key);
  if (inFlight) return inFlight;
  const run = new QuotaResetWatcher(home).startWithStatus().then(status => {
    if (status === 'active') {
      if (confirmedWatchers.size >= 64) confirmedWatchers.clear();
      confirmedWatchers.set(key, Date.now());
    } else {
      confirmedWatchers.delete(key);
    }
  }).finally(() => {
    if (activeStartRequests.get(key) === run) activeStartRequests.delete(key);
  });
  activeStartRequests.set(key, run);
  return run;
}

export function watchQuotaResets(home = agentDeckHome()): Promise<void> {
  return new QuotaResetWatcher(home).watch();
}

async function resetAlertsEnabled(home: string): Promise<boolean> {
  return (await resetAlertEnabledCache.read(alertPath(home), async () => {
    const { desktopEnabled, quotaReset } = (await readAlerts(home)).settings;
    return desktopEnabled && quotaReset;
  })) ?? false;
}

export async function processDueQuotaResets(home = agentDeckHome(), now = Date.now(),
  keepLease?: () => Promise<boolean>): Promise<void> {
  for (const scheduled of await readQuotaResets(home)) {
    if (scheduled.handled || scheduled.resetsAt > now) continue;
    if (keepLease && !(await keepLease())) return;
    await handleDueQuotaReset(scheduled.id, home, now, async entry => {
      const alert = await routeQuotaReset(entry.id, {
        kind: 'quota.reset', provider: entry.provider, window: entry.window,
        resetsAt: new Date(entry.resetsAt).toISOString(), occurredAt: new Date(now).toISOString(),
        ...(entry.accountId !== defaultQuotaAccount && { accountId: entry.accountId }),
        ...(entry.accountLabel && { accountLabel: entry.accountLabel }),
        ...(entry.pool && { pool: entry.pool }),
      }, home, now);
      // The alert's claim is atomic. A restarted watcher can resume a queued alert without repeating a sent one.
      if (alert.delivery === 'queued') await queueDesktopAlert(alert.id, home);
    });
  }
}
