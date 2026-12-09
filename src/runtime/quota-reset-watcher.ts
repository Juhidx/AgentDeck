import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { queueDesktopAlert } from './alerts/desktop';
import { routeQuotaReset } from './alerts/router';
import { readAlerts } from './alerts/store';
import { recordBackgroundFailure } from './background-diagnostics';
import { runtimeChildEnv } from './child-environment';
import { errorCode } from './files';
import { installedRuntime, launcherPath } from './install';
import { lockIsHeld, LockBusyError, withFileLock } from './locks';
import { agentDeckHome } from './paths';
import { defaultQuotaAccount } from './quota-scope';
import { handleDueQuotaReset, readQuotaResets, resetCatchUpMs } from './quota-resets';

const scheduleCheckMs = 15_000;
const retryableWatcherCodes = new Set(['EACCES', 'EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'EPERM']);

function watcherLock(home: string): string {
  return join(home, 'quota-reset-watcher.lock');
}

export async function startQuotaResetWatcher(home = agentDeckHome()): Promise<void> {
  try {
    if (!(await resetAlertsEnabled(home))) return;
    if (await lockIsHeld(watcherLock(home), true)) return;
    const cutoff = Date.now() - resetCatchUpMs;
    if (!(await readQuotaResets(home)).some(entry => !entry.handled && entry.resetsAt >= cutoff)) return;
    const runtime = await installedRuntime(home);
    if (!runtime) return;
    const launcher = launcherPath(home);
    await access(launcher);
    const child = spawn(runtime.node, [launcher, 'watch-quota-resets'], {
      detached: true, stdio: 'ignore', windowsHide: true, cwd: tmpdir(), env: runtimeChildEnv(home),
    });
    await once(child, 'spawn');
    child.unref();
  } catch (error) {
    await recordBackgroundFailure({ component: 'quota-reset-watcher', phase: 'start' }, error, home);
  }
}

export async function watchQuotaResets(home = agentDeckHome()): Promise<void> {
  let acquiredWatcherLock = false;
  try {
    await withFileLock(watcherLock(home), async renewLease => {
      acquiredWatcherLock = true;
      let watchedRelease: string | null | undefined;
      let failures = 0;
      let renewAt = 0;
      const keepLease = async (): Promise<boolean> => {
        if (Date.now() < renewAt) return true;
        try {
          await renewLease();
          renewAt = Date.now() + scheduleCheckMs;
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
          if (!(await resetAlertsEnabled(home))) return;
          const release = (await installedRuntime(home))?.release ?? null;
          if (watchedRelease === undefined) watchedRelease = release;
          if (release !== watchedRelease) return;

          const pending = (await readQuotaResets(home)).filter(entry => !entry.handled);
          if (!pending.length) return;
          const next = Math.min(...pending.map(entry => entry.resetsAt));
          const now = Date.now();
          if (next > now) await setTimeout(Math.min(next - now, scheduleCheckMs));
          else await processDueQuotaResets(home, now, keepLease);
          failures = 0;
        } catch (error) {
          if (!(error instanceof LockBusyError) && !retryableWatcherCodes.has(errorCode(error) ?? '')) throw error;
          if (++failures > 8) throw error;
          await setTimeout(Math.min(250 * 2 ** (failures - 1), scheduleCheckMs));
        }
      }
    }, { verifyOwnerIdentity: true, sweepStaging: true, lease: true });
  } catch (error) {
    if (!acquiredWatcherLock && error instanceof LockBusyError) return;
    await recordBackgroundFailure({ component: 'quota-reset-watcher', phase: 'watch' }, error, home);
    throw error;
  }
  // Recheck after releasing the lock so observations written while this watcher was exiting are picked up.
  await startQuotaResetWatcher(home);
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
