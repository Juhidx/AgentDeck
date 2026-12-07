import * as vscode from 'vscode';
import { AntigravityAccountVault } from '../runtime/accounts/antigravity';
import { AutoSwitchCoordinator, publishAutoSwitchAlert } from '../runtime/accounts/auto-switch';
import { accountDiagnostics } from '../runtime/accounts/diagnostics';
import { createAccountVaultRegistry } from '../runtime/accounts/registry';
import { syncInstalledRuntime } from '../runtime/install';
import { antigravityHomes, antigravityTranscriptHomes } from '../runtime/paths';
import { startQuotaResetWatcher } from '../runtime/quota-reset-watcher';
import { AntigravityQuotaCollector } from '../runtime/quotas/antigravity';
import { ClaudeQuotaCollector } from '../runtime/quotas/claude';
import { CodexQuotaCollector } from '../runtime/quotas/codex-grants';
import { CopilotAuth, readGhToken, readLocalCopilotToken } from '../runtime/quotas/copilot-auth';
import { CopilotQuotaCollector } from '../runtime/quotas/copilot';
import { createQuotaCollectorRegistry } from '../runtime/quotas/registry';
import { AntigravityHubSource } from '../runtime/sources/antigravity-hub';
import type { FileAccountProvider } from '../shared/accounts';
import { PROVIDER_CATALOG } from '../shared/providers';
import { AccountQuotaCardSnapshot, ProfileQuotaCardSnapshot, QuotaRefreshResult, type QuotaSample } from '../shared/quotas';
import type { ExtensionToWebview, WebviewToExtension } from '../shared/rpc';
import { AccountManager } from './account-manager';
import { autoSwitchBlock, codexAccountsManagerStatus } from './account-ui-adapters';
import type { ActivityStatus } from './activity';
import { readEditorGitHubToken, signInToGitHub } from './copilot-auth';
import { Dashboard } from './dashboard';
import { EditorFocusReporter } from './focus';
import { importQuotaNexusHistory, importQuotaNexusSettings } from './quota-nexus-import';
import type { QuotaReading } from './quota-presentation';
import { QuotaRefreshScheduler } from './quota-refresh';
import { ExtensionSettingsService } from './settings';
import { StatusBarController } from './status-bar';

interface SmokeApi {
  onMessage: vscode.Event<ExtensionToWebview>;
  sendRequest(request: WebviewToExtension): void;
  historyImport: Promise<void>;
}

export function activate(context: vscode.ExtensionContext): SmokeApi | undefined {
  const settings = new ExtensionSettingsService();
  const antigravityDataRoots = () => antigravityHomes(settings.antigravityDataDirectory);
  const antigravityContextRoots = () => antigravityTranscriptHomes(settings.antigravityDataDirectory);
  const isTestHost = context.extensionMode === vscode.ExtensionMode.Test;
  const smokeMessages = isTestHost ? new vscode.EventEmitter<ExtensionToWebview>() : undefined;
  const dashboard = new Dashboard(context.extensionUri, antigravityContextRoots, settings.chatTitles,
    smokeMessages && (message => smokeMessages.fire(message)));
  const output = vscode.window.createOutputChannel('AgentDeck');
  const status = new StatusBarController();
  const updateActivityStatus = (activity: ActivityStatus) => status.updateActivity(activity);
  const configureQuotaDisplay = () => {
    const display = settings.statusBar;
    status.configure(display);
    dashboard.updatePercentMode(display.percentMode);
    dashboard.trackActivityStatus(display.show ? updateActivityStatus : undefined);
  };
  configureQuotaDisplay();

  let disposed = false;
  let settingsImportFinished = false;
  const importSettings = importQuotaNexusSettings(context.globalState);
  const settingsImport = importSettings.catch(() => undefined)
    .finally(() => { settingsImportFinished = true; });
  const historyImport = importSettings.then(() => disposed ? undefined : importQuotaNexusHistory(context));
  void historyImport.catch(() => undefined);
  const accountUi: { manager?: AccountManager } = {};
  const mayChangeAccount = (provider: FileAccountProvider) =>
    !disposed && accountUi.manager?.isBusy() === false && !autoSwitchBlock(provider);
  const warnAccountVault = (message: string) => {
    if (!disposed) output.appendLine(message);
  };
  // The smoke profile supplies its own file-based credential.
  const copilotAuth = new CopilotAuth(isTestHost ? [readLocalCopilotToken] : [readEditorGitHubToken, readGhToken, readLocalCopilotToken]);
  const copilot = new CopilotQuotaCollector({ auth: copilotAuth, enabled: () => settings.copilotEnabled });
  const antigravityEnabled = () => settings.antigravityEnabled;
  const antigravitySource = new AntigravityHubSource();
  const antigravityVault = new AntigravityAccountVault(undefined, warnAccountVault, antigravityDataRoots, antigravitySource, antigravityEnabled);
  const antigravity = new AntigravityQuotaCollector({
    enabled: antigravityEnabled,
    cliFallback: () => settings.antigravityCliFallback,
    roots: antigravityDataRoots,
    contextRoots: antigravityContextRoots,
    source: antigravitySource,
    vault: antigravityVault,
  });
  const vaults = createAccountVaultRegistry(undefined, warnAccountVault, antigravityVault,
    () => mayChangeAccount('codex'));
  const registry = createQuotaCollectorRegistry({
    vaults, copilot, antigravity,
    codex: new CodexQuotaCollector({ enabled: () => settings.codexResetGrantsEnabled }),
    claude: new ClaudeQuotaCollector({ enabled: () => settings.claudeUsageEnabled }),
    onFailure: provider => {
      if (!disposed) output.appendLine(`${PROVIDER_CATALOG[provider].shortName} quota refresh failed.`);
    },
  });
  const runtimeSync = syncInstalledRuntime();
  const autoSwitch = new AutoSwitchCoordinator(vaults, mayChangeAccount,
    provider => { if (!disposed) output.appendLine(`${PROVIDER_CATALOG[provider].shortName} automatic account switch could not finish.`); });
  const scheduler = new QuotaRefreshScheduler(async force => {
    await settingsImport;
    if (disposed) throw new Error('AgentDeck was disposed before quota collection.');
    const histories = new Map<QuotaReading, QuotaSample[]>();
    const collectQuotas = (forced: boolean) => registry.collectWithSavedAccounts(forced, (snapshot, history) => {
      if (disposed) return;
      histories.set(snapshot, history);
      dashboard.update(snapshot, history);
    });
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
      for (const { card, history } of readings) histories.set(card, history);
      status.update(result, histories);
    }
    return result;
  }, settings.refresh, vscode.window.state.focused);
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
    settings,
    settings.onChange(change => {
      if (change.refreshSchedule) scheduler.configure(settings.refresh);
      if (change.chatTitles) dashboard.updateChatTitleSettings(settings.chatTitles);
      if (change.antigravityData) dashboard.resetTitles();
      if (change.claudeUsage) dashboard.publishAccountMessage({ type: 'accounts:changed', provider: 'claude' });
      if (change.quotaDisplay) configureQuotaDisplay();
      if (change.quotas && settingsImportFinished) void scheduler.refreshAfterCurrent().catch(onRefreshFailure);
    }),
    vscode.authentication.onDidChangeSessions(event => {
      if (event.provider.id === 'github' && settings.copilotEnabled) void scheduler.refreshAfterCurrent().catch(onRefreshFailure);
    }),
    status,
    vscode.window.registerWebviewViewProvider('agentDeck.dashboard', dashboard),
    dashboard.onRefresh(() => void scheduler.refresh().catch(onRefreshFailure)),
    dashboard.onAccountAction(request => void accounts.handle(request)),
    dashboard,
    vscode.commands.registerCommand('agentDeck.open', () => vscode.commands.executeCommand('agentDeck.dashboard.focus')),
    vscode.commands.registerCommand('agentDeck.refresh', async () => (await scheduler.refresh()).profiles.codex),
    vscode.commands.registerCommand('agentDeck.refreshAll', async () => quotaCards(await scheduler.refresh())),
    vscode.commands.registerCommand('agentDeck.togglePercentMode', () => settings.togglePercentMode()),
    vscode.commands.registerCommand('agentDeck.snoozeAlerts', async (duration?: unknown) => {
      try {
        return await dashboard.toggleAlertSnooze(duration);
      } catch {
        if (!disposed) void vscode.window.showWarningMessage('AgentDeck could not change alert mute or snooze. Try again.');
      }
    }),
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
      if (!settings.copilotEnabled || disposed) return;
      try {
        await signInToGitHub();
        if (!disposed) await scheduler.refreshAfterCurrent();
      } catch {
        if (!disposed) void vscode.window.showWarningMessage('AgentDeck could not connect to GitHub. Try again when you are ready to sign in.');
      }
    }),
    vscode.commands.registerCommand('agentDeck.uninstall', async () => {
      const remove = 'Remove Registrations';
      const choice = await vscode.window.showWarningMessage(
        'Remove AgentDeck hooks and user MCP registrations? Hook cleanup includes open local folders.', { modal: true }, remove);
      if (choice !== remove || disposed) return;
      const workspaces = vscode.workspace.workspaceFolders?.flatMap(folder => folder.uri.scheme === 'file' ? [folder.uri.fsPath] : []) ?? [];
      try {
        const { removeOwnedRegistrations } = await import('../runtime/registration-cleanup.js');
        const { removed, failures } = await removeOwnedRegistrations(workspaces);
        if (disposed) return;
        const status = removed.length ? `Removed AgentDeck registrations from ${removed.length} configuration files.` :
          'No AgentDeck registrations were removed.';
        if (failures.length) {
          failures.forEach(message => output.appendLine(message));
          output.show(true);
          void vscode.window.showWarningMessage(`${status} Some configurations could not be updated. See the AgentDeck output.`);
          return;
        }
        void vscode.window.showInformationMessage(status);
      } catch {
        if (!disposed) void vscode.window.showErrorMessage('AgentDeck could not remove registrations. Check your configuration and try again.');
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
  if (smokeMessages) {
    context.subscriptions.push(smokeMessages);
    return { onMessage: smokeMessages.event, sendRequest: request => dashboard.acceptWebviewRequest(request), historyImport };
  }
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
