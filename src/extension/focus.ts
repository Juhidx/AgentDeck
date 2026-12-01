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
  private timer: NodeJS.Timeout | undefined;
  private settingsStamp: string | undefined;
  private suppressionEnabled = false;

  constructor() {
    this.setFocused(vscode.window.state.focused);
  }

  dispose(): void {
    this.listener.dispose();
    this.setFocused(false);
  }

  private setFocused(focused: boolean): void {
    this.focused = focused;
    void this.publish();
  }

  private async publish(): Promise<void> {
    clearTimeout(this.timer);
    if (this.busy) return;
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
      if (this.focused !== wasFocused) void this.publish();
      else if (this.focused) this.timer = setTimeout(() => { void this.publish(); }, 3000);
    }
  }

  private async readSuppressionSetting(): Promise<boolean> {
    try {
      const info = await lstat(alertPath());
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
