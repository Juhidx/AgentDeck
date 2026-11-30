import * as vscode from 'vscode';
import { readAlerts } from '../runtime/alerts/store';
import { EditorFocusLease } from '../runtime/focus';

export class EditorFocusReporter implements vscode.Disposable {
  private readonly lease = new EditorFocusLease();
  private readonly listener = vscode.window.onDidChangeWindowState(state => this.setFocused(state.focused));
  private focused = false;
  private busy = false;
  private timer: NodeJS.Timeout | undefined;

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
      const enabled = wasFocused && (await readAlerts()).settings.suppressWhenEditorFocused;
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
}
