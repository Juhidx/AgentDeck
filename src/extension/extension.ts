import * as vscode from 'vscode';
import { readClaudeQuotas } from '../runtime/claude-quotas';
import { removeInstalledHooks } from '../runtime/hooks/config';
import { syncInstalledRuntime } from '../runtime/install';
import { claudeHome, codexHome } from '../runtime/paths';
import { sharedCodexQuotas } from '../runtime/quota-cache';
import { QuotaHistory } from '../runtime/quota-history';
import { startQuotaResetWatcher } from '../runtime/quota-reset-watcher';
import { ClaudeQuotaSnapshot, CodexQuotaSnapshot, QuotaSample, summarizeQuotaWindows } from '../shared/quotas';
import { Dashboard } from './dashboard';
import { EditorFocusReporter } from './focus';

const paceDisplayIntervalMs = 60_000;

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
  let codexQuota: CodexQuotaSnapshot | undefined;
  let claudeQuota: ClaudeQuotaSnapshot | undefined;
  const history = new QuotaHistory();
  let codexHistory: QuotaSample[] = [];
  let claudeHistory: QuotaSample[] = [];

  function display(): void {
    if (disposed) return;
    clearTimeout(resetTimer);
    if (codexQuota) dashboard.update(codexQuota, codexHistory);
    if (claudeQuota) dashboard.update(claudeQuota, claudeHistory);
    const nextResetAt = updateStatus(status, codexQuota, claudeQuota);
    if (nextResetAt !== null) {
      const delay = Math.max(1, Math.min(nextResetAt - Date.now(), paceDisplayIntervalMs));
      resetTimer = setTimeout(display, delay);
    }
  }

  function refresh(force = true): Promise<CodexQuotaSnapshot> {
    const failed: CodexQuotaSnapshot = { provider: 'codex', status: 'unreadable' };
    pendingRefresh ??= Promise.all([sharedCodexQuotas(force).catch(() => {
      if (!disposed) output.appendLine('Codex quota refresh failed.');
      return failed;
    }), readClaudeQuotas()]).then(async ([codex, claude]) => {
      [codexHistory, claudeHistory] = await Promise.all([
        history.read('codex', codexHome()).catch(() => []),
        history.read('claude', claudeHome()).catch(() => []),
      ]);
      codexQuota = codex;
      claudeQuota = claude;
      display();
      return codex;
    }).finally(() => {
      pendingRefresh = undefined;
    });
    return pendingRefresh;
  }

  const claudePoll = setInterval(() => {
    if (pendingRefresh) return;
    void readClaudeQuotas().then(async snapshot => {
      if (disposed || pendingRefresh || JSON.stringify(snapshot) === JSON.stringify(claudeQuota)) return;
      const recent = await history.read('claude', claudeHome()).catch(() => []);
      if (disposed || pendingRefresh || (claudeQuota?.status === 'available' && snapshot.status === 'available' &&
          snapshot.observedAt < claudeQuota.observedAt)) return;
      claudeQuota = snapshot;
      claudeHistory = recent;
      display();
    });
  }, 5000);

  context.subscriptions.push(
    new EditorFocusReporter(),
    output,
    new vscode.Disposable(() => {
      disposed = true;
      clearTimeout(resetTimer);
      clearInterval(claudePoll);
    }),
    status,
    vscode.window.registerWebviewViewProvider('agentDeck.dashboard', dashboard),
    dashboard.onRefresh(() => refresh()),
    dashboard,
    vscode.commands.registerCommand('agentDeck.open', () => vscode.commands.executeCommand('agentDeck.dashboard.focus')),
    vscode.commands.registerCommand('agentDeck.refresh', () => refresh()),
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

  void refresh(false);
  void syncInstalledRuntime().then(runtime => {
    if (runtime) return startQuotaResetWatcher();
    if (!disposed) output.appendLine('Install standalone Node.js 20 or later, add it to PATH, then reload VS Code to set up the AgentDeck companion runtime.');
  }).catch(() => {
    if (!disposed) output.appendLine('The companion runtime could not be synchronized. Run agentdeck runtime status to inspect it.');
  });
}

function updateStatus(status: vscode.StatusBarItem, codex: CodexQuotaSnapshot | undefined, claude: ClaudeQuotaSnapshot | undefined): number | null {
  const labels: string[] = [];
  const details: string[] = [];
  let nextResetAt: number | null = null;
  for (const snapshot of [codex, claude]) {
    if (snapshot?.status !== 'available') continue;
    const name = snapshot.provider === 'codex' ? 'Codex' : 'Claude';
    if (snapshot.windows.length) {
      const summary = summarizeQuotaWindows(snapshot.windows);
      labels.push(summary.usedPercent === null ? `${name} reset due` : `${name} ${Math.round(summary.usedPercent)}% used`);
      if (summary.nextResetAt !== null && (nextResetAt === null || summary.nextResetAt < nextResetAt)) nextResetAt = summary.nextResetAt;
    } else if (snapshot.provider === 'claude' && snapshot.context) {
      labels.push(`${name} context ${Math.round(snapshot.context.usedPercent)}%`);
    }
    details.push(`${name} last received ${new Date(snapshot.observedAt).toLocaleString()}`);
  }
  status.text = `$(dashboard) ${labels.length ? labels.join(' · ') : 'AgentDeck'}`;
  status.tooltip = details.length ? details.join('\n') : 'No recent quota readings';
  return nextResetAt;
}
