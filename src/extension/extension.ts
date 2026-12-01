import * as vscode from 'vscode';
import { readClaudeQuotas } from '../runtime/claude-quotas';
import { removeInstalledHooks } from '../runtime/hooks/config';
import { syncInstalledRuntime } from '../runtime/install';
import { claudeHome, codexHome } from '../runtime/paths';
import { sharedCodexQuotas } from '../runtime/quota-cache';
import { QuotaHistory } from '../runtime/quota-history';
import { startQuotaResetWatcher } from '../runtime/quota-reset-watcher';
import { ClaudeQuotaSnapshot, CodexQuotaSnapshot, summarizeQuotaWindows } from '../shared/quotas';
import { Dashboard } from './dashboard';
import { EditorFocusReporter } from './focus';
import { QuotaRefreshScheduler, QuotaRefreshSettings } from './quota-refresh';

export function activate(context: vscode.ExtensionContext): void {
  const dashboard = new Dashboard(context.extensionUri);
  const output = vscode.window.createOutputChannel('AgentDeck');
  const status = vscode.window.createStatusBarItem('agentDeck.quotas', vscode.StatusBarAlignment.Right);
  status.name = 'AgentDeck';
  status.text = '$(dashboard) AgentDeck';
  status.command = 'agentDeck.open';
  status.show();

  let disposed = false;
  const history = new QuotaHistory();
  const scheduler = new QuotaRefreshScheduler(async force => {
    const [codex, claude] = await Promise.all([
      sharedCodexQuotas(force).catch((): CodexQuotaSnapshot => {
        if (!disposed) output.appendLine('Codex quota refresh failed.');
        return { provider: 'codex', status: 'unreadable' };
      }),
      readClaudeQuotas().catch((): ClaudeQuotaSnapshot => ({ provider: 'claude', status: 'unreadable' })),
    ]);
    const [codexHistory, claudeHistory] = await Promise.all([
      history.read('codex', codexHome()).catch(() => []),
      history.read('claude', claudeHome()).catch(() => []),
    ]);
    if (!disposed) {
      dashboard.update(codex, codexHistory);
      dashboard.update(claude, claudeHistory);
      updateStatus(status, codex, claude);
    }
    return { codex, claude };
  }, refreshSettings(), vscode.window.state.focused);

  context.subscriptions.push(
    new EditorFocusReporter(),
    output,
    new vscode.Disposable(() => {
      disposed = true;
      scheduler.dispose();
    }),
    vscode.window.onDidChangeWindowState(state => scheduler.setFocus(state.focused)),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('agentDeck.refresh')) scheduler.configure(refreshSettings());
    }),
    status,
    vscode.window.registerWebviewViewProvider('agentDeck.dashboard', dashboard),
    dashboard.onRefresh(() => scheduler.refresh()),
    dashboard,
    vscode.commands.registerCommand('agentDeck.open', () => vscode.commands.executeCommand('agentDeck.dashboard.focus')),
    vscode.commands.registerCommand('agentDeck.refresh', async () => (await scheduler.refresh()).codex),
    vscode.commands.registerCommand('agentDeck.refreshAll', () => scheduler.refresh()),
    vscode.commands.registerCommand('agentDeck.uninstall', async () => {
      const remove = 'Remove Hooks';
      const choice = await vscode.window.showWarningMessage('Remove AgentDeck hooks from user settings and open local folders?', { modal: true }, remove);
      if (choice !== remove) return;
      const workspaces = vscode.workspace.workspaceFolders?.flatMap(folder => folder.uri.scheme === 'file' ? [folder.uri.fsPath] : []) ?? [];
      try {
        const plans = await removeInstalledHooks(workspaces);
        void vscode.window.showInformationMessage(plans.length ? `Removed AgentDeck hooks from ${plans.length} configuration files.` : 'No AgentDeck hooks were found.');
      } catch {
        void vscode.window.showErrorMessage('AgentDeck could not remove all hook registrations. Check your provider configurations and try again.');
      }
    }),
  );

  void scheduler.refresh(false);
  void syncInstalledRuntime().then(runtime => {
    if (runtime) return startQuotaResetWatcher();
    if (!disposed) output.appendLine('Install standalone Node.js 20 or later, add it to PATH, then reload VS Code to set up the AgentDeck companion runtime.');
  }).catch(() => {
    if (!disposed) output.appendLine('The companion runtime could not be synchronized. Run agentdeck runtime status to inspect it.');
  });
}

function refreshSettings(): QuotaRefreshSettings {
  const config = vscode.workspace.getConfiguration('agentDeck.refresh');
  const interval = config.get('activeIntervalMs', 60_000);
  return {
    activeIntervalMs: Number.isFinite(interval) ? Math.min(300_000, Math.max(30_000, interval)) : 60_000,
    pauseWhenUnfocused: config.get('pauseWhenUnfocused', true),
  };
}

function updateStatus(status: vscode.StatusBarItem, codex: CodexQuotaSnapshot, claude: ClaudeQuotaSnapshot): void {
  const labels: string[] = [];
  const details: string[] = [];
  for (const snapshot of [codex, claude]) {
    if (snapshot.status !== 'available') continue;
    const name = snapshot.provider === 'codex' ? 'Codex' : 'Claude';
    if (snapshot.windows.length) {
      const summary = summarizeQuotaWindows(snapshot.windows);
      labels.push(summary.usedPercent === null ? `${name} reset due` : `${name} ${Math.round(summary.usedPercent)}% used`);
    } else if (snapshot.provider === 'claude' && snapshot.context) {
      labels.push(`${name} context ${Math.round(snapshot.context.usedPercent)}%`);
    }
    details.push(`${name} last received ${new Date(snapshot.observedAt).toLocaleString()}`);
  }
  status.text = `$(dashboard) ${labels.length ? labels.join(' · ') : 'AgentDeck'}`;
  status.tooltip = details.length ? details.join('\n') : 'No recent quota readings';
}
