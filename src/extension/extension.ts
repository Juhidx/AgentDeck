import * as vscode from 'vscode';
import { removeInstalledHooks } from '../runtime/hooks/config';
import { syncInstalledRuntime } from '../runtime/install';
import { antigravityHomes } from '../runtime/paths';
import { startQuotaResetWatcher } from '../runtime/quota-reset-watcher';
import { AntigravityQuotaCollector } from '../runtime/quotas/antigravity';
import { ClaudeQuotaCollector } from '../runtime/quotas/claude';
import { CodexQuotaCollector } from '../runtime/quotas/codex-grants';
import { CopilotAuth, readGhToken, readLocalCopilotToken } from '../runtime/quotas/copilot-auth';
import { CopilotQuotaCollector } from '../runtime/quotas/copilot';
import { createQuotaCollectorRegistry } from '../runtime/quotas/registry';
import { QuotaSnapshots, quotaProviderNames, summarizeQuotaWindows } from '../shared/quotas';
import { readEditorGitHubToken, signInToGitHub } from './copilot-auth';
import { Dashboard } from './dashboard';
import { EditorFocusReporter } from './focus';
import { QuotaRefreshScheduler, QuotaRefreshSettings } from './quota-refresh';

export function activate(context: vscode.ExtensionContext): void {
  const dashboard = new Dashboard(context.extensionUri, antigravityDataRoots);
  const output = vscode.window.createOutputChannel('AgentDeck');
  const status = vscode.window.createStatusBarItem('agentDeck.quotas', vscode.StatusBarAlignment.Right);
  status.name = 'AgentDeck';
  status.text = '$(dashboard) AgentDeck';
  status.command = 'agentDeck.open';
  status.show();

  let disposed = false;
  const copilotAuth = new CopilotAuth([readEditorGitHubToken, readGhToken, readLocalCopilotToken]);
  const copilot = new CopilotQuotaCollector({ auth: copilotAuth, enabled: copilotEnabled });
  const antigravity = new AntigravityQuotaCollector({
    enabled: () => vscode.workspace.getConfiguration('agentDeck.antigravity').get('enable', true),
    cliFallback: () => vscode.workspace.getConfiguration('agentDeck.antigravity').get('cliFallback', false),
    roots: antigravityDataRoots,
  });
  const registry = createQuotaCollectorRegistry({
    copilot, antigravity,
    codex: new CodexQuotaCollector({ enabled: () => vscode.workspace.getConfiguration('agentDeck.codex').get('fetchResetGrants', false) }),
    claude: new ClaudeQuotaCollector({ enabled: () => vscode.workspace.getConfiguration('agentDeck.claudeCode').get('fetchUsageLimits', false) }),
    onFailure: provider => {
      if (!disposed) output.appendLine(`${quotaProviderNames[provider]} quota refresh failed.`);
    },
  });
  const scheduler = new QuotaRefreshScheduler(async force => {
    const snapshots = await registry.collectAll(force);
    const readings = await Promise.all(Object.values(snapshots).map(async snapshot => ({
      snapshot, history: await registry.readHistory(snapshot.provider, snapshot),
    })));
    if (!disposed) {
      for (const { snapshot, history } of readings) dashboard.update(snapshot, history);
      updateStatus(status, snapshots);
    }
    return snapshots;
  }, refreshSettings(), vscode.window.state.focused);
  const onRefreshFailure = () => {
    if (!disposed) dashboard.refreshFailed();
  };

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
      if (event.affectsConfiguration('agentDeck.copilot.enable') || event.affectsConfiguration('agentDeck.antigravity') ||
          event.affectsConfiguration('agentDeck.codex.fetchResetGrants') || event.affectsConfiguration('agentDeck.claudeCode.fetchUsageLimits')) {
        void scheduler.refreshAfterCurrent().catch(onRefreshFailure);
      }
    }),
    vscode.authentication.onDidChangeSessions(event => {
      if (event.provider.id === 'github' && copilotEnabled()) void scheduler.refreshAfterCurrent().catch(onRefreshFailure);
    }),
    status,
    vscode.window.registerWebviewViewProvider('agentDeck.dashboard', dashboard),
    dashboard.onRefresh(() => void scheduler.refresh().catch(onRefreshFailure)),
    dashboard,
    vscode.commands.registerCommand('agentDeck.open', () => vscode.commands.executeCommand('agentDeck.dashboard.focus')),
    vscode.commands.registerCommand('agentDeck.refresh', async () => (await scheduler.refresh()).codex),
    vscode.commands.registerCommand('agentDeck.refreshAll', () => scheduler.refresh()),
    vscode.commands.registerCommand('agentDeck.copilot.signIn', async () => {
      if (!copilotEnabled() || disposed) return;
      try {
        await signInToGitHub();
        if (!disposed) await scheduler.refreshAfterCurrent();
      } catch {
        if (!disposed) void vscode.window.showWarningMessage('AgentDeck could not connect to GitHub. Try again when you are ready to sign in.');
      }
    }),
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

  void scheduler.refresh(false).catch(onRefreshFailure);
  void syncInstalledRuntime().then(runtime => {
    if (runtime) return startQuotaResetWatcher();
    if (!disposed) output.appendLine('Install standalone Node.js 20 or later, add it to PATH, then reload VS Code to set up the AgentDeck companion runtime.');
  }).catch(() => {
    if (!disposed) output.appendLine('The companion runtime could not be synchronized. Run agentdeck runtime status to inspect it.');
  });
}

function copilotEnabled(): boolean {
  return vscode.workspace.getConfiguration('agentDeck.copilot').get('enable', true);
}

function antigravityDataRoots(): string[] {
  const root = vscode.workspace.getConfiguration('agentDeck.antigravity').get('dataDirectory', '').trim();
  return antigravityHomes(root || undefined);
}

function refreshSettings(): QuotaRefreshSettings {
  const config = vscode.workspace.getConfiguration('agentDeck.refresh');
  const interval = config.get('activeIntervalMs', 60_000);
  return {
    activeIntervalMs: Number.isFinite(interval) ? Math.min(300_000, Math.max(30_000, interval)) : 60_000,
    pauseWhenUnfocused: config.get('pauseWhenUnfocused', true),
  };
}

function updateStatus(status: vscode.StatusBarItem, snapshots: QuotaSnapshots): void {
  const labels: string[] = [];
  const details: string[] = [];
  for (const snapshot of Object.values(snapshots)) {
    if (snapshot.status !== 'available') continue;
    const name = quotaProviderNames[snapshot.provider];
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
