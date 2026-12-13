import { alertPath, readAlerts, toggleAlertSnooze, updateAlertSettings } from '../runtime/alerts/store';
import { fileStamp } from '../runtime/files';
import { startQuotaResetWatcher } from '../runtime/quota-reset-watcher';
import { activeAlertSnooze, type AlertQuietSettings } from '../shared/alerts';
import type { ActivityMessage } from '../shared/rpc';
import { object } from '../shared/validation';
import { errorFeedback } from './ui-feedback';

export interface AlertActivityHost {
  isDisposed(): boolean;
  isWatching(): boolean;
  shouldPoll(): boolean;
  isShowingAlerts(): boolean;
  now(): number;
  currentQuiet(): AlertQuietSettings;
  updateQuietStatus(update: { muted: boolean; snoozedUntil?: string | undefined }): void;
  send(message: ActivityMessage): void;
  poll(): Promise<void>;
}

/**
 * Coordinates alert settings mutations, snooze/mute transitions, and alert history polling
 * for `ActivityPanel`.
 */
export class AlertActivityCoordinator {
  private alertStamp: string | undefined;
  private alertRevision = 0;

  constructor(private readonly home: string, private readonly host: AlertActivityHost) {}

  invalidateStamp(): void {
    this.alertStamp = undefined;
  }

  async patchSettings(update: unknown) {
    if (this.host.isDisposed()) return;
    const settings = await updateAlertSettings(update, this.home);
    if (!this.host.isDisposed()) {
      this.settingsChanged(settings);
      const patch = object(update);
      if (patch?.desktopEnabled === true || patch?.quotaReset === true) {
        void startQuotaResetWatcher(this.home);
      }
      void this.host.poll().catch(() => undefined);
    }
    return settings;
  }

  async toggleSnooze(duration?: unknown): Promise<boolean | undefined> {
    if (this.host.isDisposed()) return;
    const settings = await toggleAlertSnooze(duration, this.home, () => this.host.now());
    if (!this.host.isDisposed()) {
      this.settingsChanged(settings);
      await this.host.poll();
    }
    return settings.muted;
  }

  async update(): Promise<void> {
    try {
      const revision = this.alertRevision;
      const next = await fileStamp(alertPath(this.home)) ?? 'missing';
      if (next === this.alertStamp) {
        const quiet = this.host.currentQuiet();
        if (quiet.snoozedUntil && !activeAlertSnooze(quiet, this.host.now())) this.publishQuiet(quiet);
        return;
      }
      const snapshot = await readAlerts(this.home);
      if (!this.host.shouldPoll() || revision !== this.alertRevision) return;
      this.alertStamp = next;
      this.publishQuiet(snapshot.settings);
      if (this.host.isWatching()) {
        const { desktopEnabled, sound } = snapshot.settings;
        const latest = snapshot.history[0]?.event;
        this.host.send({ type: 'alerts:strip', desktopEnabled, sound, ...(latest && { latest }) });
        if (this.host.isShowingAlerts()) this.host.send({ type: 'alerts:update', snapshot });
      }
    } catch (error) {
      if (this.host.isWatching() && this.host.isShowingAlerts()) {
        this.host.send(errorFeedback('alerts', 'Could not read alert history.', error));
      }
    }
  }

  private settingsChanged(settings: AlertQuietSettings): void {
    this.alertRevision++;
    this.alertStamp = undefined;
    this.publishQuiet(settings);
  }

  private publishQuiet(settings: AlertQuietSettings): void {
    const { muted } = settings;
    const snoozedUntil = activeAlertSnooze(settings, this.host.now());
    this.host.updateQuietStatus({ muted, snoozedUntil });
    if (this.host.isWatching()) {
      this.host.send({ type: 'alerts:quiet', settings: { muted, ...(snoozedUntil && { snoozedUntil }) } });
    }
  }
}
