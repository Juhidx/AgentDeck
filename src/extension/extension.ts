import * as vscode from 'vscode';
import { AntigravityAccountVault } from '../runtime/accounts/antigravity';
import { AutoSwitchCoordinator, publishAutoSwitchAlert } from '../runtime/accounts/auto-switch';
import { accountDiagnostics } from '../runtime/accounts/diagnostics';
import { createAccountVaultRegistry } from '../runtime/accounts/registry';
import { defaultHookMigrationService } from '../runtime/hooks/config';
import { syncInstalledRuntime } from '../runtime/install';
import { antigravityHomes, antigravityTranscriptHomes } from '../runtime/paths';
import { startQuotaResetWatcher } from '../runtime/quota-reset-watcher';
import { AntigravityQuotaCollector } from '../runtime/quotas/antigravity';
import { ClaudeQuotaCollector } from '../runtime/quotas/claude';
import { CodexQuotaCollector } from '../runtime/quotas/codex-grants';
import { CopilotAuth, readGhToken, readLocalCopilotToken } from '../runtime/quotas/copilot-auth';
import { CopilotQuotaCollector } from '../runtime/quotas/copilot';
import { createQuotaCollectorRegistry } from '../runtime/quotas/registry';
import { AntigravityHubSource } from '../runtime/sources/antigravity-source';
import type { FileAccountProvider } from '../shared/accounts';
import { PROVIDER_CATALOG } from '../shared/providers';
import { AccountQuotaCardSnapshot, ProfileQuotaCardSnapshot, QuotaRefreshResult, summarizeQuotaWindows } from '../shared/quotas';
import { AccountManager } from './account-manager';
import { autoSwitchBlock, claudeUsageEnabled, codexAccountsManagerStatus } from './account-ui-adapters';
import { readEditorGitHubToken, signInToGitHub } from './copilot-auth';
import { Dashboard } from './dashboard';
import { EditorFocusReporter } from './focus';
import { QuotaRefreshScheduler, QuotaRefreshSettings } from './quota-refresh';

export function activate(context: vscode.ExtensionContext): void {
  const dashboard = new Dashboard(context.extensionUri, antigravityContextRoots);
  const output = vscode.window.createOutputChannel('AgentDeck');
  const status = vscode.window.createStatusBarItem('agentDeck.quotas', vscode.StatusBarAlignment.Right);
  status.name = 'AgentDeck';
  status.text = '$(dashboard) AgentDeck';
  status.command = 'agentDeck.open';
  status.show();

  let disposed = false;
  const accountUi: { manager?: AccountManager } = {};
  const mayChangeAccount = (provider: FileAccountProvider) =>
    !disposed && accountUi.manager?.isBusy() === false && !autoSwitchBlock(provider);
  const warnAccountVault = (message: string) => {
    if (!disposed) output.appendLine(message);
  };
  const copilotAuth = new CopilotAuth([readEditorGitHubToken, readGhToken, readLocalCopilotToken]);
  const copilot = new CopilotQuotaCollector({ auth: copilotAuth, enabled: copilotEnabled });
  const antigravityEnabled = () => vscode.workspace.getConfiguration('agentDeck.antigravity').get('enable', true);
  const antigravitySource = new AntigravityHubSource();
  const antigravityVault = new AntigravityAccountVault(undefined, warnAccountVault, antigravityDataRoots, antigravitySource, antigravityEnabled);
  const antigravity = new AntigravityQuotaCollector({
    enabled: antigravityEnabled,
    cliFallback: () => vscode.workspace.getConfiguration('agentDeck.antigravity').get('cliFallback', false),
    roots: antigravityDataRoots,
    contextRoots: antigravityContextRoots,
    source: antigravitySource,
    vault: antigravityVault,
  });
  const vaults = createAccountVaultRegistry(undefined, warnAccountVault, antigravityVault,
    () => mayChangeAccount('codex'));
  const registry = createQuotaCollectorRegistry({
    vaults, copilot, antigravity,
    codex: new CodexQuotaCollector({ enabled: () => vscode.workspace.getConfiguration('agentDeck.codex').get('fetchResetGrants', false) }),
    claude: new ClaudeQuotaCollector({ enabled: claudeUsageEnabled }),
    onFailure: provider => {
      if (!disposed) output.appendLine(`${PROVIDER_CATALOG[provider].shortName} quota refresh failed.`);
    },
  });
  const runtimeSync = syncInstalledRuntime();
  const autoSwitch = new AutoSwitchCoordinator(vaults, mayChangeAccount,
    provider => { if (!disposed) output.appendLine(`${PROVIDER_CATALOG[provider].shortName} automatic account switch could not finish.`); });
  const collectQuotas = (force: boolean) =>
    registry.collectWithSavedAccounts(force, (snapshot, history) => {
      if (!disposed) dashboard.update(snapshot, history);
    });
  const scheduler = new QuotaRefreshScheduler(async force => {
    const observed = await collectQuotas(force);
    const switched = await autoSwitch.evaluate(observed.accounts);
    await Promise.all(switched.map(async ({ provider, event }) => {
      if (!disposed) dashboard.publishAccountMessage({ type: 'accounts:changed', provider });
      if (!disposed) accountUi.manager?.afterAccountChange(provider);
      try {
        await runtimeSync.catch(() => null);
        await publishAutoSwitchAlert(event);
      } catch {
        if (!disposed) output.appendLine(`${PROVIDER_CATALOG[provider].shortName} automatic account switch alert could not be recorded.`);
      }
    }));
    const result = switched.length && !disposed ? await collectQuotas(false) : observed;
    const readings = await Promise.all(result.accounts.map(async card => ({ card, history: await registry.readAccountHistory(card) })));
    if (!disposed) {
      dashboard.updateSavedAccounts(readings);
      updateStatus(status, result);
    }
    return result;
  }, refreshSettings(), vscode.window.state.focused);
  const onRefreshFailure = (error: unknown) => {
    if (!disposed) dashboard.refreshFailed(error);
  };
  const accounts = new AccountManager(vaults, () => scheduler.refreshAfterCurrent(), message => {
    if (!disposed) dashboard.publishAccountMessage(message);
  }, undefined, warnAccountVault);
  accountUi.manager = accounts;

  context.subscriptions.push(
    new vscode.Disposable(() => {
      disposed = true;
      scheduler.dispose();
    }),
    new EditorFocusReporter(),
    output,
    accounts,
    vscode.window.onDidChangeWindowState(state => scheduler.setFocus(state.focused)),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('agentDeck.refresh')) scheduler.configure(refreshSettings());
      if (event.affectsConfiguration('agentDeck.claudeCode.fetchUsageLimits')) {
        dashboard.publishAccountMessage({ type: 'accounts:changed', provider: 'claude' });
      }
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
    dashboard.onAccountAction(request => void accounts.handle(request)),
    dashboard,
    vscode.commands.registerCommand('agentDeck.open', () => vscode.commands.executeCommand('agentDeck.dashboard.focus')),
    vscode.commands.registerCommand('agentDeck.refresh', async () => (await scheduler.refresh()).profiles.codex),
    vscode.commands.registerCommand('agentDeck.refreshAll', async () => quotaCards(await scheduler.refresh())),
    vscode.commands.registerCommand('agentDeck.switchAccount', (target?: unknown) => accounts.switchAccount(target)),
    vscode.commands.registerCommand('agentDeck.showDiagnostics', async () => {
      const report = await accountDiagnostics({ vaults, codexAccountsManager: codexAccountsManagerStatus() });
      if (disposed) return report;
      output.appendLine('AgentDeck account diagnostics');
      output.appendLine(`Windows vault location: ${report.vaultLocation}`);
      output.appendLine(`Codex credential store: ${report.codex.credentialStore}`);
      output.appendLine(`Codex Accounts Manager: ${report.codex.accountsManager}`);
      output.appendLine(`Claude Code credential store: ${report.claude.credentialStore}`);
      output.appendLine(`Antigravity credential store: ${report.antigravity.credentialStore}`);
      if (report.vaultLocation === 'outside-profile') {
        output.appendLine('The account vault is outside the Windows user profile. Check its directory permissions.');
      }
      if (report.codex.accountsManager === 'active' || report.codex.accountsManager === 'enabled') {
        output.appendLine('Disable Codex Accounts Manager before using AgentDeck auto-switch or token refresh.');
      }
      if (report.claude.credentialStore === 'keychain-unsupported') {
        output.appendLine('The default macOS Claude Code profile uses Keychain. Account switching requires a file-based profile.');
      }
      output.show(true);
      return report;
    }),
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
        const plans = await defaultHookMigrationService.removeAll(workspaces);
        void vscode.window.showInformationMessage(plans.length ? `Removed AgentDeck hooks from ${plans.length} configuration files.` : 'No AgentDeck hooks were found.');
      } catch {
        void vscode.window.showErrorMessage('AgentDeck could not remove all hook registrations. Check your provider configurations and try again.');
      }
    }),
  );

  void scheduler.refresh(false).catch(onRefreshFailure);
  void runtimeSync.then(runtime => {
    if (disposed) return;
    if (runtime) return startQuotaResetWatcher();
    output.appendLine('Install standalone Node.js 20 or later, add it to PATH, then reload VS Code to set up the AgentDeck companion runtime.');
  }).catch(() => {
    if (!disposed) output.appendLine('The companion runtime could not be synchronized. Run agentdeck runtime status to inspect it.');
  });
}

function copilotEnabled(): boolean {
  return vscode.workspace.getConfiguration('agentDeck.copilot').get('enable', true);
}

function antigravityDataRoots(): string[] {
  return antigravityHomes(antigravityDataDirectory());
}

function antigravityContextRoots(): string[] {
  return antigravityTranscriptHomes(antigravityDataDirectory());
}

function antigravityDataDirectory(): string | undefined {
  return vscode.workspace.getConfiguration('agentDeck.antigravity').get('dataDirectory', '').trim() || undefined;
}

function refreshSettings(): QuotaRefreshSettings {
  const config = vscode.workspace.getConfiguration('agentDeck.refresh');
  const interval = config.get('activeIntervalMs', 60_000);
  return {
    activeIntervalMs: Number.isFinite(interval) ? Math.min(300_000, Math.max(30_000, interval)) : 60_000,
    pauseWhenUnfocused: config.get('pauseWhenUnfocused', true),
  };
}

function quotaCards(result: QuotaRefreshResult): (ProfileQuotaCardSnapshot | AccountQuotaCardSnapshot)[] {
  return Object.values(result.profiles).flatMap((snapshot): (ProfileQuotaCardSnapshot | AccountQuotaCardSnapshot)[] => {
    if ('disabled' in snapshot && snapshot.disabled) return [];
    const accounts = result.accounts.filter(card => card.provider === snapshot.provider);
    if (accounts.some(card => card.isActive)) return accounts;
    return [
      { ...snapshot, schemaVersion: 1, accountId: 'default', accountLabel: PROVIDER_CATALOG[snapshot.provider].shortName, isActive: true },
      ...accounts,
    ];
  });
}

function updateStatus(status: vscode.StatusBarItem, result: QuotaRefreshResult): void {
  const labels: string[] = [];
  const details: string[] = [];
  for (const snapshot of Object.values(result.profiles)) {
    const name = PROVIDER_CATALOG[snapshot.provider].shortName;
    const active = result.accounts.find(card => card.provider === snapshot.provider && card.isActive &&
      card.status === 'available' && card.source !== 'cached-inactive' && card.windows.length > 0);
    const windows = active?.windows ?? (snapshot.status === 'available' ? snapshot.windows : []);
    if (windows.length) {
      const summary = summarizeQuotaWindows(windows);
      labels.push(summary.usedPercent === null ? `${name} reset due` : `${name} ${Math.round(summary.usedPercent)}% used`);
    } else if (snapshot.provider === 'claude' && snapshot.status === 'available' && snapshot.context) {
      labels.push(`${name} context ${Math.round(snapshot.context.usedPercent)}%`);
    }
    if (snapshot.status === 'available') {
      const scope = result.accounts.some(card => card.provider === snapshot.provider) ? ' local profile' : '';
      details.push(`${name}${scope} last received ${new Date(snapshot.observedAt).toLocaleString()}`);
    }
  }
  for (const card of result.accounts) {
    const label = `${PROVIDER_CATALOG[card.provider].shortName} (${card.accountLabel})${card.isActive ? ' · Active' : ''}`;
    const summary = summarizeQuotaWindows(card.windows);
    const usage = summary.usedPercent !== null ? `${Math.round(summary.usedPercent)}% used` : card.windows.length ? 'Reset due' : 'Quota unavailable';
    const received = card.observedAt ? ` · ${new Date(card.observedAt).toLocaleString()}` : '';
    const cached = card.source === 'cached-inactive' && card.observedAt ? ' · Cached' : '';
    details.push(`${label} · ${usage}${cached}${received}`);
  }
  status.text = `$(dashboard) ${labels.length ? labels.join(' · ') : 'AgentDeck'}`;
  status.tooltip = details.length ? details.join('\n') : 'No recent quota readings';
}
