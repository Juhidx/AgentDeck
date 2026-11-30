import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { alertPath, readAlerts, updateAlertSettings } from '../runtime/alerts/store';
import { readSessions } from '../runtime/live';
import { agentDeckHome } from '../runtime/paths';
import { AlertSettings, AlertSnapshot } from '../shared/alerts';
import { LiveSession } from '../shared/sessions';

type ActivityMessage = { type: 'live'; rows: LiveSession[] } | { type: 'alerts'; snapshot: AlertSnapshot } |
  { type: 'alert-settings-saved'; settings: AlertSettings } |
  { type: 'live-error' | 'alerts-error' | 'alert-settings-error' };

export class ActivityPanel {
  private readonly home = agentDeckHome();
  private watching = false;
  private showingAlerts = false;
  private reading = false;
  private timer: NodeJS.Timeout | undefined;
  private eventStamp: string | undefined;
  private alertStamp: string | undefined;

  constructor(private readonly send: (message: ActivityMessage) => void) {}

  setVisible(visible: boolean): void {
    this.watching = visible;
    clearTimeout(this.timer);
    if (visible) {
      this.eventStamp = undefined;
      this.alertStamp = undefined;
      void this.poll();
    }
  }

  selectTab(tab: string): void {
    this.showingAlerts = tab === 'alerts';
    if (this.showingAlerts) this.alertStamp = undefined;
    if (this.watching) void this.poll();
  }

  async saveSettings(update: unknown): Promise<void> {
    try {
      const settings = await updateAlertSettings(update, this.home);
      this.alertStamp = undefined;
      if (this.watching) {
        this.send({ type: 'alert-settings-saved', settings });
        await this.poll();
      }
    } catch {
      if (this.watching) this.send({ type: 'alert-settings-error' });
    }
  }

  private async poll(): Promise<void> {
    if (!this.watching || this.reading) return;
    this.reading = true;
    clearTimeout(this.timer);
    try {
      await this.updateLive();
      if (this.watching && this.showingAlerts) await this.updateAlerts();
    } finally {
      this.reading = false;
      if (this.watching) this.timer = setTimeout(() => { void this.poll(); }, 1500);
    }
  }

  private async updateLive(): Promise<void> {
    try {
      const next = await stamp(join(this.home, 'events'));
      if (next === this.eventStamp) return;
      const rows = await readSessions(this.home);
      if (!this.watching) return;
      this.eventStamp = next;
      this.send({ type: 'live', rows });
    } catch {
      if (this.watching) this.send({ type: 'live-error' });
    }
  }

  private async updateAlerts(): Promise<void> {
    try {
      const next = await stamp(alertPath(this.home));
      if (next === this.alertStamp) return;
      const snapshot = await readAlerts(this.home);
      if (!this.watching) return;
      this.alertStamp = next;
      this.send({ type: 'alerts', snapshot });
    } catch {
      if (this.watching) this.send({ type: 'alerts-error' });
    }
  }
}

async function stamp(path: string): Promise<string> {
  try {
    const info = await lstat(path);
    return `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return 'missing';
  }
}
