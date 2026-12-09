import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { queueDesktopAlert } from './alerts/desktop';
import { routeQuotaReset } from './alerts/router';
import { readAlerts } from './alerts/store';
import { recordBackgroundFailure } from './background-diagnostics';
import { detachedCompanion } from './detached-companion';
import { errorCode } from './files';
import { installedRuntime } from './install';
import { lockIsHeld, LockBusyError, withFileLock } from './locks';
import { agentDeckHome } from './paths';
import { defaultQuotaAccount } from './quota-scope';
import { handleDueQuotaReset, readQuotaResets, resetCatchUpMs } from './quota-resets';

const scheduleCheckMs = 15_000;
const retryableWatcherCodes = new Set(['EACCES', 'EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'EPERM']);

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

export class QuotaResetWatcher {
  private readonly dependencies: QuotaResetWatcherDependencies;
  private readonly lockPath: string;

  constructor(private readonly home = agentDeckHome(), dependencies: Partial<QuotaResetWatcherDependencies> = {}) {
    this.lockPath = join(home, 'quota-reset-watcher.lock');
    this.dependencies = {
      clock: Date.now,
      wait: setTimeout,
      isEnabled: resetAlertsEnabled,
      isLocked: lockIsHeld,
      withLease: withFileLock,
      currentRelease: async home => (await installedRuntime(home))?.release ?? null,
      readSchedule: readQuotaResets,
      processDue: processDueQuotaResets,
      launcher: detachedCompanion,
      ...dependencies,
    };
  }

  async start(): Promise<void> {
    const { clock, isEnabled, isLocked, readSchedule, launcher } = this.dependencies;
    try {
      if (!(await isEnabled(this.home))) return;
      if (await isLocked(this.lockPath, true)) return;
      const cutoff = clock() - resetCatchUpMs;
      if (!(await readSchedule(this.home)).some(entry => !entry.handled && entry.resetsAt >= cutoff)) return;
      await launcher.launch(this.home, ['watch-quota-resets']);
    } catch (error) {
      await recordBackgroundFailure({ component: 'quota-reset-watcher', phase: 'start' }, error, this.home);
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
    let watchedRelease: string | null | undefined;
    let failures = 0;
    let renewAt = 0;
    const keepLease = async (): Promise<boolean> => {
      if (clock() < renewAt) return true;
      try {
        await renewLease();
        renewAt = clock() + scheduleCheckMs;
        return true;
      } catch (error) {
        // A successor removes the old owner's heartbeat during recovery.
        if (errorCode(error) === 'ENOENT') return false;
        throw error;
      }
    };
    for (;;) {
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
        if (next > now) await wait(Math.min(next - now, scheduleCheckMs));
        else await processDue(this.home, now, keepLease);
        failures = 0;
      } catch (error) {
        if (!(error instanceof LockBusyError) && !retryableWatcherCodes.has(errorCode(error) ?? '')) throw error;
        if (++failures > 8) throw error;
        await wait(Math.min(250 * 2 ** (failures - 1), scheduleCheckMs));
      }
    }
  }
}

export function startQuotaResetWatcher(home = agentDeckHome()): Promise<void> {
  return new QuotaResetWatcher(home).start();
}

export function watchQuotaResets(home = agentDeckHome()): Promise<void> {
  return new QuotaResetWatcher(home).watch();
}

async function resetAlertsEnabled(home: string): Promise<boolean> {
  const { desktopEnabled, quotaReset } = (await readAlerts(home)).settings;
  return desktopEnabled && quotaReset;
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
