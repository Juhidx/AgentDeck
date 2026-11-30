import * as vscode from 'vscode';
import { syncInstalledRuntime } from '../runtime/install';
import { sharedCodexQuotas } from '../runtime/quota-cache';
import { CodexQuotaSnapshot, summarizeQuotaWindows } from '../shared/quotas';
import { Dashboard } from './dashboard';

export function activate(context: vscode.ExtensionContext): void {
  const dashboard = new Dashboard(context.extensionUri);
  const output = vscode.window.createOutputChannel('AgentDeck');
  const status = vscode.window.createStatusBarItem('agentDeck.quotas', vscode.StatusBarAlignment.Right);
  status.name = 'AgentDeck';
  status.text = '$(dashboard) AgentDeck';
  status.command = 'agentDeck.open';
  status.show();

  let pendingRefresh: Promise<CodexQuotaSnapshot> | undefined;
  let resetTimer: NodeJS.Timeout | undefined;
  let disposed = false;

  function display(snapshot: CodexQuotaSnapshot): CodexQuotaSnapshot {
    if (disposed) return snapshot;
    clearTimeout(resetTimer);
    dashboard.update(snapshot);
    const nextResetAt = updateStatus(status, snapshot);
    if (nextResetAt !== null) {
      const delay = Math.max(1, Math.min(nextResetAt - Date.now(), 0x7fffffff));
      resetTimer = setTimeout(() => display(snapshot), delay);
    }
    return snapshot;
  }

  function refresh(force = true): Promise<CodexQuotaSnapshot> {
    pendingRefresh ??= sharedCodexQuotas(force).then(display, () => {
      if (!disposed) output.appendLine('Codex quota refresh failed.');
      return display({ provider: 'codex', status: 'unreadable' });
    }).finally(() => {
      pendingRefresh = undefined;
    });
    return pendingRefresh;
  }

  context.subscriptions.push(
    output,
    new vscode.Disposable(() => {
      disposed = true;
      clearTimeout(resetTimer);
    }),
    status,
    vscode.window.registerWebviewViewProvider('agentDeck.dashboard', dashboard),
    dashboard.onRefresh(() => refresh()),
    dashboard,
    vscode.commands.registerCommand('agentDeck.open', () => vscode.commands.executeCommand('agentDeck.dashboard.focus')),
    vscode.commands.registerCommand('agentDeck.refresh', () => refresh()),
  );

  void refresh(false);
  void syncInstalledRuntime().catch(() => {
    output.appendLine('The companion runtime could not be synchronized. Run agentdeck runtime status to inspect it.');
  });
}

function updateStatus(status: vscode.StatusBarItem, snapshot: CodexQuotaSnapshot): number | null {
  if (snapshot.status !== 'available') {
    status.text = '$(dashboard) AgentDeck';
    status.tooltip = snapshot.status === 'unreadable' ? 'Codex session logs could not be read' : 'No recent Codex quota reading';
    return null;
  }

  const { usedPercent, nextResetAt } = summarizeQuotaWindows(snapshot.windows);
  status.text = usedPercent === null ? '$(dashboard) Codex reset due' : `$(dashboard) Codex ${Math.round(usedPercent)}% used`;
  const detail = usedPercent === null ? 'All recorded Codex windows reached their scheduled reset' : 'Highest recorded usage across current Codex windows';
  status.tooltip = `${detail}\nRead from session logs at ${new Date(snapshot.observedAt).toLocaleString()}`;
  return nextResetAt;
}
