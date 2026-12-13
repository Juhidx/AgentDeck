import * as vscode from 'vscode';
import { AntigravityAccountVault } from '../runtime/accounts/antigravity';
import { UsageAnalyticsCoordinator } from '../runtime/analytics/coordinator';
import { createUsageAnalyticsRegistry } from '../runtime/analytics/registry';
import { AutoSwitchCoordinator, publishAutoSwitchAlert } from '../runtime/accounts/auto-switch';
import { createAccountVaultRegistry } from '../runtime/accounts/registry';
import { errorCodeSuffix, RuntimeError } from '../runtime/files';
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
import { AccountQuotaCardSnapshot, ProfileQuotaCardSnapshot, QuotaRefreshResult, type QuotaRefreshTarget,
  type QuotaSample, type UsageQuotaSnapshot } from '../shared/quotas';
import type { ExtensionToWebview, WebviewToExtension } from '../shared/rpc';
import { AccountManager } from './account-manager';
import { autoSwitchBlock } from './account-ui-adapters';
import type { ActivityStatus } from './activity';
import { AnalyticsBackgroundIndexer } from './analytics-background';
import { AnalyticsMaintenanceController } from './analytics-maintenance';
import { AnalyticsPanel, analyticsViewType } from './analytics-panel';
import { AnalyticsQuotaEvidence } from '../runtime/analytics/quota-evidence';
import { readEditorGitHubToken, signInToGitHub } from './copilot-auth';
import { Dashboard } from './dashboard';
import { collectDiagnostics, collectHookCardStatuses } from './diagnostics';
import { EditorFocusReporter } from './focus';
import { importQuotaNexusHistory, importQuotaNexusSettings } from './quota-nexus-import';
import type { QuotaReading } from './quota-presentation';
import { QuotaRefreshScheduler } from './quota-refresh';
import { ExtensionSettingsService } from './settings';
import { StatusBarController } from './status-bar';
import { errorFeedback } from './ui-feedback';

interface SmokeApi {
  onMessage: vscode.Event<ExtensionToWebview>;
  sendRequest(request: WebviewToExtension): void;
  historyImport: Promise<void>;
}

export function activate(context: vscode.ExtensionContext): SmokeApi | undefined {
  const settings = new ExtensionSettingsService();
  const antigravityDataRoots = () => antigravityHomes(settings.antigravityDataDirectory);
  const antigravityContextRoots = () => antigravityTranscriptHomes(settings.antigravityDataDirectory);
  const createAnalyticsRegistry = () => createUsageAnalyticsRegistry(antigravityContextRoots);
  const analyticsHolder: { panel?: AnalyticsPanel; background?: AnalyticsBackgroundIndexer } = {};
  const byokSecretKey = 'agentDeck.analytics.byokApiKey';
  const byokSecrets = {
    get: () => Promise.resolve(context.secrets.get(byokSecretKey)),
    set: (value: string) => Promise.resolve(context.secrets.store(byokSecretKey, value)),
    delete: () => Promise.resolve(context.secrets.delete(byokSecretKey)),
  };
  const analyticsMaintenance = new AnalyticsMaintenanceController(
    () => settings.analyticsEnabled,
    createAnalyticsRegistry,
    undefined,
    undefined,
    event => {
      if (event.cancelOnly) analyticsHolder.background?.cancelActive();
      analyticsHolder.panel?.handleMutation(event);
    },
    undefined,
    byokSecrets,
  );
  const analytics = new AnalyticsPanel(context.extensionUri, () => settings.analyticsEnabled,
    () => new UsageAnalyticsCoordinator(createAnalyticsRegistry()),
    undefined, undefined, new AnalyticsQuotaEvidence(undefined, antigravityDataRoots),
    undefined, undefined, analyticsMaintenance, () => settings.analyticsBackgroundIndex,
    visible => analyticsHolder.background?.setPaused(visible), byokSecrets);
  analyticsHolder.panel = analytics;
  const output = vscode.window.createOutputChannel('AgentDeck');
  const analyticsBackground = new AnalyticsBackgroundIndexer(
    () => settings.analyticsEnabled,
    () => settings.analyticsBackgroundIndex,
    () => new UsageAnalyticsCoordinator(createAnalyticsRegistry()),
    vscode.window.state.focused,
    {
      onError: (provider, error) => {
        if (!disposed) output.appendLine(`Background ${PROVIDER_CATALOG[provider].shortName} analytics indexing failed${errorCodeSuffix(error)}.`);
      },
    },
  );
  analyticsHolder.background = analyticsBackground;
  const isTestHost = context.extensionMode === vscode.ExtensionMode.Test;
  const smokeMessages = isTestHost ? new vscode.EventEmitter<ExtensionToWebview>() : undefined;
  const dashboard = new Dashboard(context.extensionUri, antigravityContextRoots, settings,
    smokeMessages && (message => smokeMessages.fire(message)), collectHookCardStatuses);
  dashboard.setAnalyticsEnabled(settings.analyticsEnabled);
  const status = new StatusBarController();
  const updateActivityStatus = (activity: ActivityStatus) => status.updateActivity(activity);
  const configureQuotaDisplay = () => {
    const display = settings.statusBar;
    status.configure(display);
    dashboard.updatePercentMode(display.percentMode);
    if (display.providerOrder) dashboard.updateProviderOrder(display.providerOrder);
  };
  configureQuotaDisplay();
  dashboard.trackActivityStatus(updateActivityStatus);
  const publishQuotaOptIns = () => dashboard.updateQuotaOptIns({
    codexResetGrants: settings.codexResetGrantsEnabled,
    claudeUsageLimits: settings.claudeUsageEnabled,
  });
  publishQuotaOptIns();

  let disposed = false;
  let lastQuotas: QuotaRefreshResult | undefined;
  let lastHistories = new Map<QuotaReading, readonly QuotaSample[]>();
  let diagnosticsOutput: vscode.OutputChannel | undefined;
  let settingsImportFinished = false;
  const importSettings = importQuotaNexusSettings(context.globalState);
  const reportImport = (message: string) => { if (!disposed) output.appendLine(message); };
  const settingsImport = importSettings.catch((error: unknown) => {
    reportImport(`Quota Nexus settings import failed${errorCodeSuffix(error)}. AgentDeck will retry on the next launch.`);
  })
    .finally(() => { settingsImportFinished = true; });
  const historyImport = settingsImport.then(() => disposed ? undefined : importQuotaNexusHistory(context, reportImport));
  void historyImport.catch((error: unknown) => {
    reportImport(`Quota Nexus history import failed${errorCodeSuffix(error)}. AgentDeck will retry on the next launch.`);
  });
  const accountUi: { manager?: AccountManager } = {};
  const mayChangeAccount = (provider: FileAccountProvider) =>
    !disposed && settings.fileQuotaEnabled(provider) && accountUi.manager?.isBusy() === false && !autoSwitchBlock(provider);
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
    enabled: provider => settings.fileQuotaEnabled(provider),
    codex: new CodexQuotaCollector({ enabled: () => settings.fileQuotaEnabled('codex') && settings.codexResetGrantsEnabled }),
    claude: new ClaudeQuotaCollector({ enabled: () => settings.fileQuotaEnabled('claude') && settings.claudeUsageEnabled }),
    onFailure: provider => {
      if (!disposed) output.appendLine(`${PROVIDER_CATALOG[provider].shortName} quota refresh failed.`);
    },
  });
  const runtimeSync = syncInstalledRuntime();
  const autoSwitch = new AutoSwitchCoordinator(vaults, mayChangeAccount,
    provider => { if (!disposed) output.appendLine(`${PROVIDER_CATALOG[provider].shortName} automatic account switch could not finish.`); });
  const savedReadings = (cards: AccountQuotaCardSnapshot[], histories: Map<QuotaReading, readonly QuotaSample[]>) =>
    Promise.all(cards.map(async card => {
      const history = histories.get(card) ?? await registry.readAccountHistory(card);
      histories.set(card, history);
      return { card, history };
    }));
  const publishQuotas = async (collected: QuotaRefreshResult, histories: Map<QuotaReading, readonly QuotaSample[]>,
    target?: QuotaRefreshTarget, profile?: UsageQuotaSnapshot) => {
    const readings = await savedReadings(collected.accounts, histories);
    const result = registry.applyAvailability(collected);
    if (disposed) return result;
    lastQuotas = result;
    lastHistories = histories;
    for (const snapshot of Object.values(result.profiles)) {
      if (snapshot === profile || snapshot !== collected.profiles[snapshot.provider]) dashboard.update(snapshot, histories.get(snapshot));
    }
    const retained = new Set(result.accounts);
    dashboard.updateSavedAccounts(readings.filter(({ card }) => retained.has(card)), target);
    dashboard.updateRelayQuotas(result);
    status.update(result, lastHistories);
    return result;
  };
  const scheduler = new QuotaRefreshScheduler(async force => {
    await settingsImport;
    if (disposed) throw new Error('AgentDeck was disposed before quota collection.');
    const histories = new Map<QuotaReading, readonly QuotaSample[]>();
    const collectQuotas = (forced: boolean) => registry.collectWithSavedAccounts(forced, (snapshot, history) => {
      if (disposed) return;
      histories.set(snapshot, history);
      dashboard.update(snapshot, history);
    }, async (snapshot, cards) => {
      const { provider } = snapshot;
      if (disposed) return;
      const readings = cards && await savedReadings(cards, histories);
      const collectedDisabled = snapshot.status !== 'available' && snapshot.disabled;
      if (disposed || (!settings.fileQuotaEnabled(provider) && !collectedDisabled)) return;
      status.updateProvider(snapshot, cards, histories);
      if (readings) dashboard.updateProviderSavedAccounts(provider, readings);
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
    return publishQuotas(result, histories);
  }, settings.refresh, vscode.window.state.focused, undefined, error => {
    if (!disposed) output.appendLine(`Background quota refresh failed${errorCodeSuffix(error)}.`);
  });
  const collectTarget = async (target: QuotaRefreshTarget): Promise<QuotaRefreshResult> => {
    if (!settings.fileQuotaEnabled(target.provider)) throw new RuntimeError('Quota collection is disabled for this provider.');
    const previous = lastQuotas;
    if (!previous) throw new Error('Quota collection has not initialized.');
    const histories = new Map(lastHistories);
    let result: QuotaRefreshResult;
    let updatedProfile: UsageQuotaSnapshot | undefined;
    if (target.accountId !== undefined) {
      const card = await registry.savedAccounts(target.provider)?.collect(target.accountId, true);
      if (!card || !previous.accounts.some(row => row.provider === card.provider && row.accountId === card.accountId)) {
        throw new Error('The saved account is no longer available.');
      }
      result = { ...previous, accounts: previous.accounts.map(row =>
        row.provider === card.provider && row.accountId === card.accountId ? { ...card, isActive: row.isActive } : row) };
    } else {
      const { snapshot, accounts } = await registry.collectProvider(target.provider, true, (profile, history) => {
        histories.set(profile, history);
      });
      if (!accounts) throw new Error('The provider account list could not be refreshed.');
      updatedProfile = snapshot;
      result = { profiles: { ...previous.profiles, [snapshot.provider]: snapshot },
        accounts: [...previous.accounts.filter(row => row.provider !== target.provider), ...accounts] };
    }
    const current = new Set<QuotaReading>([...Object.values(result.profiles), ...result.accounts]);
    for (const reading of histories.keys()) if (!current.has(reading)) histories.delete(reading);
    return publishQuotas(result, histories, target, updatedProfile);
  };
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
    vscode.window.onDidChangeWindowState(state => {
      scheduler.setFocus(state.focused);
      analyticsBackground.setFocused(state.focused);
    }),
    settings,
    settings.onChange(change => {
      if (change.analytics) {
        dashboard.setAnalyticsEnabled(settings.analyticsEnabled);
        configureQuotaDisplay();
        if (!settings.analyticsEnabled) analytics.dispose();
        analyticsBackground.reconfigure();
      }
      if (change.analyticsBackgroundIndex) {
        analytics.reconfigureBackgroundIndex();
        analyticsBackground.reconfigure();
      }
      if (change.refreshSchedule) scheduler.configure(settings.refresh);
      if (change.chatTitles) dashboard.updateChatTitleSettings(settings.chatTitles);
      if (change.antigravityData) dashboard.resetTitles();
      if (change.claudeUsage) dashboard.publishAccountMessage({ type: 'accounts:changed', provider: 'claude' });
      if (change.quotaDisplay) configureQuotaDisplay();
      if (change.quotas) {
        publishQuotaOptIns();
        if (settingsImportFinished) void scheduler.refreshAfterCurrent().catch(onRefreshFailure);
      }
    }),
    vscode.authentication.onDidChangeSessions(event => {
      if (event.provider.id === 'github' && settings.copilotEnabled) void scheduler.refreshAfterCurrent().catch(onRefreshFailure);
    }),
    status,
    analyticsBackground,
    analyticsMaintenance,
    analytics,
    vscode.window.registerWebviewPanelSerializer(analyticsViewType, analytics),
    vscode.commands.registerCommand('agentDeck.openAnalytics', (target?: unknown) => analytics.open(target)),
    vscode.commands.registerCommand('agentDeck.analytics.exportHeatmap', () => analytics.open({ tab: 'export' })),
    vscode.commands.registerCommand('agentDeck.analytics.exportBackup', () => analytics.exportPortableBackup('overall')),
    vscode.commands.registerCommand('agentDeck.analytics.importBackup', () => analytics.importPortableBackup()),
    vscode.commands.registerCommand('agentDeck.analytics.rebuildIndex', () => analyticsMaintenance.rebuildIndex(undefined, { notify: true })),
    vscode.commands.registerCommand('agentDeck.analytics.refreshPricing', () => analyticsMaintenance.refreshPricing(true)),
    vscode.commands.registerCommand('agentDeck.analytics.clearDerivedData', () => analyticsMaintenance.clearDerivedData('pick', undefined, true)),
    vscode.window.registerWebviewViewProvider('agentDeck.dashboard', dashboard),
    dashboard.onRefresh(request => {
      if (!request) {
        void scheduler.refresh().catch(onRefreshFailure);
        return;
      }
      void scheduler.refreshTarget(request.target, () => collectTarget(request.target))
        .then(() => request.reply(), error => {
          const feedback = errorFeedback('quotas', 'Could not refresh this quota card. Try again.', error);
          request.reply(feedback.message, feedback.code);
        });
    }),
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
      const { version } = context.extension.packageJSON as { version?: unknown };
      const report = await collectDiagnostics(vaults, settings, lastQuotas,
        typeof version === 'string' ? version : 'unknown', context.globalState.get('agentDeck.quotaNexusImported', false));
      if (disposed) return report;
      if (!diagnosticsOutput) {
        diagnosticsOutput = vscode.window.createOutputChannel('AgentDeck Diagnostics');
        context.subscriptions.push(diagnosticsOutput);
      }
      diagnosticsOutput.clear();
      diagnosticsOutput.appendLine(JSON.stringify(report, null, 2));
      diagnosticsOutput.show(true);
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
    if (snapshot.status !== 'available' && snapshot.disabled) return [];
    const accounts = result.accounts.filter(card => card.provider === snapshot.provider);
    if (accounts.some(card => card.isActive)) return accounts;
    return [
      { ...snapshot, schemaVersion: 1, accountId: 'default', accountLabel: PROVIDER_CATALOG[snapshot.provider].shortName, isActive: true },
      ...accounts,
    ];
  });
}
