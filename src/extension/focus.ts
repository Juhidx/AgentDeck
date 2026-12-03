import { unwatchFile, watchFile } from 'node:fs';
import { lstat } from 'node:fs/promises';
import * as vscode from 'vscode';
import { alertPath, readAlerts } from '../runtime/alerts/store';
import { errorCode } from '../runtime/files';
import { EditorFocusLease } from '../runtime/focus';

export class EditorFocusReporter implements vscode.Disposable {
  private readonly lease = new EditorFocusLease();
  private readonly listener = vscode.window.onDidChangeWindowState(state => this.setFocused(state.focused));
  private focused = false;
  private busy = false;
  private pending = false;
  private timer: NodeJS.Timeout | undefined;
  private settingsStamp: string | undefined;
  private suppressionEnabled = false;
  private readonly settingsPath = alertPath();
  private readonly settingsChanged = () => { if (this.focused) void this.publish(); };

  constructor() {
    // Stat watching follows atomic replacement and detects the first creation.
    watchFile(this.settingsPath, { persistent: false, interval: 1500 }, this.settingsChanged);
    this.setFocused(vscode.window.state.focused);
  }

  dispose(): void {
    this.listener.dispose();
    unwatchFile(this.settingsPath, this.settingsChanged);
    this.setFocused(false);
  }

  private setFocused(focused: boolean): void {
    this.focused = focused;
    void this.publish();
  }

  private async publish(): Promise<void> {
    clearTimeout(this.timer);
    if (this.busy) {
      this.pending = true;
      return;
    }
    this.busy = true;
    const wasFocused = this.focused;
    try {
      const enabled = wasFocused && await this.readSuppressionSetting();
      if (this.focused && enabled) await this.lease.renew();
      else await this.lease.clear();
    } catch {
      // Temporary filesystem failures leave the previous heartbeat to expire.
    } finally {
      this.busy = false;
      const again = this.pending;
      this.pending = false;
      if (again) void this.publish();
      else if (this.focused && this.suppressionEnabled) this.timer = setTimeout(() => { void this.publish(); }, 3000);
    }
  }

  private async readSuppressionSetting(): Promise<boolean> {
    try {
      const info = await lstat(this.settingsPath);
      const stamp = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      if (stamp !== this.settingsStamp) {
        this.suppressionEnabled = (await readAlerts()).settings.suppressWhenEditorFocused;
        this.settingsStamp = stamp;
      }
      return this.suppressionEnabled;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      this.settingsStamp = undefined;
      this.suppressionEnabled = false;
      return false;
    }
  }
}
