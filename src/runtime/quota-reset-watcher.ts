import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { deliverDesktopAlert } from './alerts/desktop';
import { routeQuotaReset } from './alerts/router';
import { readAlerts } from './alerts/store';
import { installedRuntime, launcherPath } from './install';
import { lockIsHeld, LockBusyError, withFileLock } from './locks';
import { agentDeckHome } from './paths';
import { markQuotaResetHandled, readQuotaResets, resetCatchUpMs } from './quota-resets';

const scheduleCheckMs = 15_000;

function watcherLock(home: string): string {
  return join(home, 'quota-reset-watcher.lock');
}

export async function startQuotaResetWatcher(home = agentDeckHome()): Promise<void> {
  const settings = (await readAlerts(home)).settings;
  if (!settings.desktopEnabled || !settings.quotaReset) return;
  if (await lockIsHeld(watcherLock(home))) return;
  const cutoff = Date.now() - resetCatchUpMs;
  if (!(await readQuotaResets(home)).some(entry => !entry.handled && entry.resetsAt >= cutoff)) return;
  const runtime = await installedRuntime(home);
  if (!runtime) return;
  const child = spawn(runtime.node, [launcherPath(home), 'watch-quota-resets'], {
    detached: true, stdio: 'ignore', windowsHide: true, cwd: home, env: { ...process.env, AGENTDECK_HOME: home },
  });
  child.once('error', () => undefined);
  child.unref();
}

export async function watchQuotaResets(home = agentDeckHome()): Promise<void> {
  const release = (await installedRuntime(home))?.release;
  try {
    await withFileLock(watcherLock(home), async () => {
      for (;;) {
        if ((await installedRuntime(home))?.release !== release) {
          return;
        }
        const pending = (await readQuotaResets(home)).filter(entry => !entry.handled)
          .sort((left, right) => left.resetsAt - right.resetsAt);
        const next = pending[0];
        if (!next) return;
        const now = Date.now();
        if (next.resetsAt > now) {
          await setTimeout(Math.min(next.resetsAt - now, scheduleCheckMs));
          continue;
        }
        await processDueQuotaResets(home, now);
      }
    });
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
    return;
  }
  // Recheck after releasing the lock so observations written while this watcher was exiting are picked up.
  await startQuotaResetWatcher(home);
}

export async function processDueQuotaResets(home = agentDeckHome(), now = Date.now()): Promise<void> {
  for (const entry of await readQuotaResets(home)) {
    if (entry.handled || entry.resetsAt > now) continue;
    if (entry.resetsAt >= now - resetCatchUpMs) {
      const alert = await routeQuotaReset(entry.id, {
        kind: 'quota.reset', provider: entry.provider, window: entry.window,
        resetsAt: new Date(entry.resetsAt).toISOString(), occurredAt: new Date(now).toISOString(),
      }, home);
      // The alert's claim is atomic. A restarted watcher can resume a queued alert without repeating a sent one.
      if (alert.delivery === 'queued') await deliverDesktopAlert(alert.id, home);
    }
    await markQuotaResetHandled(entry.id, home);
  }
}
