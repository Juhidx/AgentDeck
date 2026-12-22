import { dirname } from 'node:path';
import { AdviceSamples } from '../runtime/analytics/advice-samples';
import { HistoryClear } from '../runtime/analytics/history-clear';
import * as vscode from 'vscode';
import { AntigravityAccountVault } from '../runtime/accounts/antigravity';
import { AutoSwitchCoordinator, publishAutoSwitchAlert } from '../runtime/accounts/auto-switch';
import { createAccountVaultRegistry, type AccountVaultRegistry } from '../runtime/accounts/registry';
import { UsageAnalyticsCoordinator } from '../runtime/analytics/coordinator';
import { createImportedUsageOverlay } from '../runtime/analytics/imported-overlay';
import { AnalyticsArchiveStore } from '../runtime/analytics/portable-archive';
import { AccountOwnershipResolver } from '../runtime/analytics/project-identity';
import { AnalyticsQuotaEvidence } from '../runtime/analytics/quota-evidence';
import { createUsageAnalyticsRegistry } from '../runtime/analytics/registry';
import { AnalyticsStateStore } from '../runtime/analytics/state';
import { errorCodeSuffix, RuntimeError } from '../runtime/files';
import { syncInstalledRuntime } from '../runtime/install';
import { antigravityHomes, antigravityTranscriptHomes } from '../runtime/paths';
import { startQuotaResetWatcher } from '../runtime/quota-reset-watcher';
import { AntigravityQuotaCollector } from '../runtime/quotas/antigravity';
import { ClaudeQuotaCollector } from '../runtime/quotas/claude';
import { CodexQuotaCollector } from '../runtime/quotas/codex-grants';
import { CopilotQuotaCollector } from '../runtime/quotas/copilot';
import { CopilotAuth, readGhToken, readLocalCopilotToken } from '../runtime/quotas/copilot-auth';
import { createQuotaCollectorRegistry, type QuotaCollectorRegistry } from '../runtime/quotas/registry';
import { AntigravityHubSource } from '../runtime/sources/antigravity-hub';
import type { FileAccountProvider } from '../shared/accounts';
import { PROVIDER_CATALOG } from '../shared/providers';
import { AccountQuotaCardSnapshot, ProfileQuotaCardSnapshot, QuotaRefreshResult, type QuotaRefreshTarget,
  type QuotaSample, type UsageQuotaSnapshot } from '../shared/quotas';
import type { ExtensionToWebview, WebviewToExtension } from '../shared/rpc';
import { SessionMetadataReader } from '../runtime/analytics/session-metadata';
import { AccountManager } from './account-manager';
import { autoSwitchBlock } from './account-ui-adapters';
import type { ActivityStatus } from './activity';
import { AnalyticsBackgroundIndexer } from './analytics-background';
import { AnalyticsMaintenanceController } from './analytics-maintenance';
import { AnalyticsPanel, analyticsViewType } from './analytics-panel';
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

export interface SmokeApi {
  onMessage: vscode.Event<ExtensionToWebview>;
  sendRequest(request: WebviewToExtension): void;
  historyImport: Promise<void>;
}

const byokSecretKey = 'agentDeck.analytics.byokApiKey';

/**
 * Extension composition root managing analytics, quotas, accounts, dashboard,
 * status bar, and VS Code command subscriptions across the extension lifecycle.
 */
class AgentDeckApp {
  private readonly settings = new ExtensionSettingsService();
  private readonly output = vscode.window.createOutputChannel('AgentDeck');
  private readonly status = new StatusBarController();
  private readonly isTestHost: boolean;
  private readonly smokeMessages: vscode.EventEmitter<ExtensionToWebview> | undefined;
  private readonly dashboard: Dashboard;
  private readonly analyticsMaintenance: AnalyticsMaintenanceController;
  private readonly analytics: AnalyticsPanel;
  private readonly analyticsBackground: AnalyticsBackgroundIndexer;
  private readonly vaults: AccountVaultRegistry;
  private readonly registry: QuotaCollectorRegistry;
  private readonly autoSwitch: AutoSwitchCoordinator;
  private readonly scheduler: QuotaRefreshScheduler;
  private readonly accounts: AccountManager;
  private readonly runtimeSync = syncInstalledRuntime();
  private readonly settingsImport: Promise<void>;
  private readonly historyImport: Promise<void>;

  private disposed = false;
  private settingsImportFinished = false;
  private lastQuotas: QuotaRefreshResult | undefined;
  private lastHistories = new Map<QuotaReading, readonly QuotaSample[]>();
  private diagnosticsOutput: vscode.OutputChannel | undefined;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.isTestHost = context.extensionMode === vscode.ExtensionMode.Test;
    this.smokeMessages = this.isTestHost ? new vscode.EventEmitter<ExtensionToWebview>() : undefined;

    const antigravityDataRoots = () => antigravityHomes(this.settings.antigravityDataDirectory);
    const antigravityContextRoots = () => antigravityTranscriptHomes(this.settings.antigravityDataDirectory);

    const analytics = this.createAnalyticsSubsystem(antigravityDataRoots, antigravityContextRoots);
    this.analyticsMaintenance = analytics.maintenance;
    this.analytics = analytics.panel;
    this.analyticsBackground = analytics.background;

    this.dashboard = new Dashboard(
      context.extensionUri,
      antigravityContextRoots,
      this.settings,
      this.smokeMessages && (message => this.smokeMessages?.fire(message)),
      collectHookCardStatuses,
    );
    this.dashboard.setAnalyticsEnabled(this.settings.analyticsEnabled);
    this.dashboard.setPauseWhenUnfocused(this.settings.refresh.pauseWhenUnfocused);
    this.dashboard.setFocused(vscode.window.state.focused);
    this.configureQuotaDisplay();
    this.dashboard.trackActivityStatus((activity: ActivityStatus) => this.status.updateActivity(activity));
    this.publishQuotaOptIns();

    const reportImport = (message: string) => { if (!this.disposed) this.output.appendLine(message); };
    this.settingsImport = importQuotaNexusSettings(context.globalState)
      .catch((error: unknown) => {
        reportImport(`Quota Nexus settings import failed${errorCodeSuffix(error)}. AgentDeck will retry on the next launch.`);
      })
      .finally(() => { this.settingsImportFinished = true; });
    this.historyImport = this.settingsImport.then(() => this.disposed ? undefined : importQuotaNexusHistory(context, reportImport));
    void this.historyImport.catch((error: unknown) => {
      reportImport(`Quota Nexus history import failed${errorCodeSuffix(error)}. AgentDeck will retry on the next launch.`);
    });

    const quotas = this.createQuotaAndAccountSubsystem(antigravityDataRoots, antigravityContextRoots);
    this.vaults = quotas.vaults;
    this.registry = quotas.registry;
    this.autoSwitch = quotas.autoSwitch;
    this.scheduler = quotas.scheduler;
    this.accounts = quotas.accounts;

    this.registerSubscriptions();
  }

  start(): SmokeApi | undefined {
    void this.scheduler.refresh(false).catch(error => this.onRefreshFailure(error));
    void this.runtimeSync.then(runtime => {
      if (this.disposed) return;
      if (runtime) return startQuotaResetWatcher();
      this.output.appendLine('Install standalone Node.js 20 or later, add it to PATH, then reload VS Code to set up the AgentDeck companion runtime.');
    }).catch(() => {
      if (!this.disposed) this.output.appendLine('The companion runtime could not be synchronized. Run agentdeck runtime status to inspect it.');
    });
    if (this.smokeMessages) {
      this.context.subscriptions.push(this.smokeMessages);
      return {
        onMessage: this.smokeMessages.event,
        sendRequest: request => this.dashboard.acceptWebviewRequest(request),
        historyImport: this.historyImport,
      };
    }
    return undefined;
  }

  private createAnalyticsSubsystem(
    antigravityDataRoots: () => string[],
    antigravityContextRoots: () => string[],
  ) {
    const createAnalyticsRegistry = () => createUsageAnalyticsRegistry(antigravityContextRoots);
    const byokSecrets = {
      get: () => Promise.resolve(this.context.secrets.get(byokSecretKey)),
      set: (value: string) => Promise.resolve(this.context.secrets.store(byokSecretKey, value)),
      delete: () => Promise.resolve(this.context.secrets.delete(byokSecretKey)),
    };
    const maintenance = new AnalyticsMaintenanceController(
      () => this.settings.analyticsEnabled,
      createAnalyticsRegistry,
      undefined,
      undefined,
      event => {
        if (event.cancelOnly) this.analyticsBackground.cancelActive();
        this.analytics.handleMutation(event);
      },
      undefined,
      byokSecrets,
    );
    const archiveStore = new AnalyticsArchiveStore();
    const ownership = new AccountOwnershipResolver();
    const analyticsState = new AnalyticsStateStore();
    const importedOverlay = createImportedUsageOverlay(archiveStore, ownership, analyticsState);
    const evidence = new AnalyticsQuotaEvidence(undefined, antigravityDataRoots);
    const storage = this.context.globalStorageUri;
    const legacyProfile = storage && !storage.authority && (storage.scheme === 'file' || storage.scheme === 'vscode-userdata')
      ? dirname(storage.with({ scheme: 'file' }).fsPath) : undefined;
    const panel = new AnalyticsPanel(this.context.extensionUri, () => this.settings.analyticsEnabled, {
      createReader: () => new UsageAnalyticsCoordinator(createAnalyticsRegistry(), undefined, importedOverlay),
      state: analyticsState,
      sessionMetadata: new SessionMetadataReader(() => this.settings.chatTitles, antigravityContextRoots),
      readAccounts: async provider => {
        const state = await this.vaults.find(provider)?.list();
        return Promise.all((state?.accounts ?? []).map(async account => {
          const samples = await evidence.historyFor(provider, account.accountId).catch(() => []);
          const weekly = samples.filter(row => row.durationMinutes === 10080).sort((a, b) => b.observedAt - a.observedAt);
          return { ...account, weeklyReadings: weekly.filter((row, index) =>
            weekly.findIndex(other => other.pool === row.pool) === index) };
        }));
      },
      samples: new AdviceSamples(antigravityContextRoots),
      evidence, historyClear: new HistoryClear(undefined, legacyProfile, evidence),
      maintenance,
      backgroundIndexMode: () => this.settings.analyticsBackgroundIndex,
      onVisibilityChange: visible => this.analyticsBackground.setPaused(visible),
      secrets: byokSecrets,
      archiveStore,
      ownership,
    });
    const background = new AnalyticsBackgroundIndexer(
      () => this.settings.analyticsEnabled,
      () => this.settings.analyticsBackgroundIndex,
      () => new UsageAnalyticsCoordinator(createAnalyticsRegistry()),
      vscode.window.state.focused,
      {
        onError: (provider, error) => {
          if (!this.disposed) {
            this.output.appendLine(`Background ${PROVIDER_CATALOG[provider].shortName} analytics indexing failed${errorCodeSuffix(error)}.`);
          }
        },
      },
    );
    return { maintenance, panel, background };
  }

  private createQuotaAndAccountSubsystem(
    antigravityDataRoots: () => string[],
    antigravityContextRoots: () => string[],
  ) {
    const mayChangeAccount = (provider: FileAccountProvider) =>
      !this.disposed && this.settings.fileQuotaEnabled(provider) && this.accounts.isBusy() === false && !autoSwitchBlock(provider);
    const warnAccountVault = (message: string) => {
      if (!this.disposed) this.output.appendLine(message);
    };
    // The smoke profile supplies its own file-based credential.
    const copilotAuth = new CopilotAuth(this.isTestHost ? [readLocalCopilotToken] : [readEditorGitHubToken, readGhToken, readLocalCopilotToken]);
    const copilot = new CopilotQuotaCollector({ auth: copilotAuth, enabled: () => this.settings.copilotEnabled });
    const antigravityEnabled = () => this.settings.antigravityEnabled;
    const antigravitySource = new AntigravityHubSource();
    const antigravityVault = new AntigravityAccountVault(undefined, warnAccountVault, antigravityDataRoots, antigravitySource, antigravityEnabled);
    const antigravity = new AntigravityQuotaCollector({
      enabled: antigravityEnabled,
      cliFallback: () => this.settings.antigravityCliFallback,
      roots: antigravityDataRoots,
      contextRoots: antigravityContextRoots,
      source: antigravitySource,
      vault: antigravityVault,
    });
    const vaults = createAccountVaultRegistry(undefined, warnAccountVault, antigravityVault, () => mayChangeAccount('codex'));
    const registry = createQuotaCollectorRegistry({
      vaults, copilot, antigravity,
      enabled: provider => this.settings.fileQuotaEnabled(provider),
      codex: new CodexQuotaCollector({ enabled: () => this.settings.fileQuotaEnabled('codex') && this.settings.codexResetGrantsEnabled }),
      claude: new ClaudeQuotaCollector({ enabled: () => this.settings.fileQuotaEnabled('claude') && this.settings.claudeUsageEnabled }),
      onFailure: provider => {
        if (!this.disposed) this.output.appendLine(`${PROVIDER_CATALOG[provider].shortName} quota refresh failed.`);
      },
    });
    const autoSwitch = new AutoSwitchCoordinator(vaults, mayChangeAccount,
      provider => { if (!this.disposed) this.output.appendLine(`${PROVIDER_CATALOG[provider].shortName} automatic account switch could not finish.`); });
    const scheduler = new QuotaRefreshScheduler(
      force => this.runScheduledRefresh(force),
      this.settings.refresh,
      vscode.window.state.focused,
      undefined,
      error => {
        if (!this.disposed) this.output.appendLine(`Background quota refresh failed${errorCodeSuffix(error)}.`);
      },
    );
    const accounts = new AccountManager(
      vaults,
      () => this.scheduler.refreshAfterCurrent(),
      message => { if (!this.disposed) this.dashboard.publishAccountMessage(message); },
      undefined,
      warnAccountVault,
    );
    return { vaults, registry, autoSwitch, scheduler, accounts };
  }

  private configureQuotaDisplay(): void {
    const display = this.settings.statusBar;
    this.status.configure(display);
    this.dashboard.updatePercentMode(display.percentMode);
    if (display.providerOrder) this.dashboard.updateProviderOrder(display.providerOrder);
  }

  private publishQuotaOptIns(): void {
    this.dashboard.updateQuotaOptIns({
      codexResetGrants: this.settings.codexResetGrantsEnabled,
      claudeUsageLimits: this.settings.claudeUsageEnabled,
    });
  }

  private savedReadings(cards: AccountQuotaCardSnapshot[], histories: Map<QuotaReading, readonly QuotaSample[]>) {
    return Promise.all(cards.map(async card => {
      const history = histories.get(card) ?? await this.registry.readAccountHistory(card);
      histories.set(card, history);
      return { card, history };
    }));
  }

  private async publishQuotas(
    collected: QuotaRefreshResult,
    histories: Map<QuotaReading, readonly QuotaSample[]>,
    target?: QuotaRefreshTarget,
    profile?: UsageQuotaSnapshot,
  ): Promise<QuotaRefreshResult> {
    const readings = await this.savedReadings(collected.accounts, histories);
    const result = this.registry.applyAvailability(collected);
    if (this.disposed) return result;
    this.lastQuotas = result;
    this.analytics.refreshAccountStrip();
    this.lastHistories = histories;
    for (const snapshot of Object.values(result.profiles)) {
      if (snapshot === profile || snapshot !== collected.profiles[snapshot.provider]) {
        this.dashboard.update(snapshot, histories.get(snapshot));
      }
    }
    const retained = new Set(result.accounts);
    this.dashboard.updateSavedAccounts(readings.filter(({ card }) => retained.has(card)), target);
    this.dashboard.updateRelayQuotas(result);
    this.status.update(result, this.lastHistories);
    return result;
  }

  private async runScheduledRefresh(force: boolean): Promise<QuotaRefreshResult> {
    await this.settingsImport;
    if (this.disposed) throw new Error('AgentDeck was disposed before quota collection.');
    const histories = new Map<QuotaReading, readonly QuotaSample[]>();
    const collectQuotas = (forced: boolean) => this.registry.collectWithSavedAccounts(forced, (snapshot, history) => {
      if (this.disposed) return;
      histories.set(snapshot, history);
      this.dashboard.update(snapshot, history);
    }, async (snapshot, cards) => {
      const { provider } = snapshot;
      if (this.disposed) return;
      const readings = cards && await this.savedReadings(cards, histories);
      const collectedDisabled = snapshot.status !== 'available' && snapshot.disabled;
      if (this.disposed || (!this.settings.fileQuotaEnabled(provider) && !collectedDisabled)) return;
      this.status.updateProvider(snapshot, cards, histories);
      if (readings) this.dashboard.updateProviderSavedAccounts(provider, readings);
    });
    const observed = await collectQuotas(force);
    const switched = await this.autoSwitch.evaluate(observed.accounts);
    await Promise.all(switched.map(async ({ provider, event }) => {
      if (!this.disposed) this.dashboard.publishAccountMessage({ type: 'accounts:changed', provider });
      if (!this.disposed) this.accounts.afterAccountChange(provider);
      try {
        await this.runtimeSync.catch(() => null);
        await publishAutoSwitchAlert(event);
      } catch {
        if (!this.disposed) this.output.appendLine(`${PROVIDER_CATALOG[provider].shortName} automatic account switch alert could not be recorded.`);
      }
    }));
    const result = switched.length && !this.disposed ? await collectQuotas(false) : observed;
    return this.publishQuotas(result, histories);
  }

  private async collectTarget(target: QuotaRefreshTarget): Promise<QuotaRefreshResult> {
    if (!this.settings.fileQuotaEnabled(target.provider)) throw new RuntimeError('Quota collection is disabled for this provider.');
    const previous = this.lastQuotas;
    if (!previous) throw new Error('Quota collection has not initialized.');
    const histories = new Map(this.lastHistories);
    let result: QuotaRefreshResult;
    let updatedProfile: UsageQuotaSnapshot | undefined;
    if (target.accountId !== undefined) {
      const card = await this.registry.savedAccounts(target.provider)?.collect(target.accountId, true);
      if (!card || !previous.accounts.some(row => row.provider === card.provider && row.accountId === card.accountId)) {
        throw new Error('The saved account is no longer available.');
      }
      result = {
        ...previous,
        accounts: previous.accounts.map(row =>
          row.provider === card.provider && row.accountId === card.accountId ? { ...card, isActive: row.isActive } : row),
      };
    } else {
      const { snapshot, accounts } = await this.registry.collectProvider(target.provider, true, (profile, history) => {
        histories.set(profile, history);
      });
      if (!accounts) throw new Error('The provider account list could not be refreshed.');
      updatedProfile = snapshot;
      result = {
        profiles: { ...previous.profiles, [snapshot.provider]: snapshot },
        accounts: [...previous.accounts.filter(row => row.provider !== target.provider), ...accounts],
      };
    }
    const current = new Set<QuotaReading>([...Object.values(result.profiles), ...result.accounts]);
    for (const reading of histories.keys()) if (!current.has(reading)) histories.delete(reading);
    return this.publishQuotas(result, histories, target, updatedProfile);
  }

  private onRefreshFailure(error: unknown): void {
    if (!this.disposed) this.dashboard.refreshFailed(error);
  }

  private registerSubscriptions(): void {
    this.context.subscriptions.push(
      new vscode.Disposable(() => {
        this.disposed = true;
        this.scheduler.dispose();
      }),
      new EditorFocusReporter(),
      this.output,
      this.accounts,
      vscode.window.onDidChangeWindowState(state => {
        this.scheduler.setFocus(state.focused);
        this.analyticsBackground.setFocused(state.focused);
        this.dashboard.setFocused(state.focused);
      }),
      this.settings,
      this.settings.onChange(change => this.handleSettingsChange(change)),
      vscode.authentication.onDidChangeSessions(event => {
        if (event.provider.id === 'github' && this.settings.copilotEnabled) {
          void this.scheduler.refreshAfterCurrent().catch(error => this.onRefreshFailure(error));
        }
      }),
      this.status,
      this.analyticsBackground,
      this.analyticsMaintenance,
      this.analytics,
      vscode.window.registerWebviewPanelSerializer(analyticsViewType, this.analytics),
      vscode.window.registerWebviewViewProvider('agentDeck.dashboard', this.dashboard),
      this.dashboard.onRefresh(request => {
        if (!request) {
          void this.scheduler.refresh().catch(error => this.onRefreshFailure(error));
          return;
        }
        void this.scheduler.refreshTarget(request.target, () => this.collectTarget(request.target))
          .then(() => request.reply(), error => {
            const feedback = errorFeedback('quotas', 'Could not refresh this quota card. Try again.', error);
            request.reply(feedback.message, feedback.code);
          });
      }),
      this.dashboard.onAccountAction(request => void this.accounts.handle(request)),
      this.dashboard,
      ...this.registerCommands(),
    );
  }

  private handleSettingsChange(change: Parameters<Parameters<ExtensionSettingsService['onChange']>[0]>[0]): void {
    if (change.analytics) {
      this.dashboard.setAnalyticsEnabled(this.settings.analyticsEnabled);
      this.configureQuotaDisplay();
      if (!this.settings.analyticsEnabled) this.analytics.close();
      this.analyticsBackground.reconfigure();
    }
    if (change.analyticsBackgroundIndex) {
      this.analytics.reconfigureBackgroundIndex();
      this.analyticsBackground.reconfigure();
    }
    if (change.refreshSchedule) {
      this.scheduler.configure(this.settings.refresh);
      this.dashboard.setPauseWhenUnfocused(this.settings.refresh.pauseWhenUnfocused);
    }
    if (change.chatTitles || change.antigravityData) this.analytics.refreshSessionMetadata();
    if (change.chatTitles) this.dashboard.updateChatTitleSettings(this.settings.chatTitles);
    if (change.antigravityData) this.dashboard.resetTitles();
    if (change.claudeUsage) this.dashboard.publishAccountMessage({ type: 'accounts:changed', provider: 'claude' });
    if (change.quotaDisplay) this.configureQuotaDisplay();
    if (change.quotas) {
      this.publishQuotaOptIns();
      if (this.settingsImportFinished) void this.scheduler.refreshAfterCurrent().catch(error => this.onRefreshFailure(error));
    }
  }

  private registerCommands(): vscode.Disposable[] {
    return [
      vscode.commands.registerCommand('agentDeck.openAnalytics', (target?: unknown) => this.analytics.open(target)),
      vscode.commands.registerCommand('agentDeck.analytics.exportHeatmap', () => this.analytics.open({ tab: 'export' })),
      vscode.commands.registerCommand('agentDeck.analytics.exportBackup', () => this.analytics.exportPortableBackup('overall')),
      vscode.commands.registerCommand('agentDeck.analytics.importBackup', () => this.analytics.importPortableBackup()),
      vscode.commands.registerCommand('agentDeck.analytics.rebuildIndex', () => this.analyticsMaintenance.rebuildIndex(undefined, { notify: true })),
      vscode.commands.registerCommand('agentDeck.analytics.refreshPricing', () => this.analyticsMaintenance.refreshPricing(true)),
      vscode.commands.registerCommand('agentDeck.analytics.clearDerivedData', () => this.analyticsMaintenance.clearDerivedData('pick', undefined, true)),
      vscode.commands.registerCommand('agentDeck.open', () => vscode.commands.executeCommand('agentDeck.dashboard.focus')),
      vscode.commands.registerCommand('agentDeck.refresh', async () => (await this.scheduler.refresh()).profiles.codex),
      vscode.commands.registerCommand('agentDeck.refreshAll', async () => quotaCards(await this.scheduler.refresh())),
      vscode.commands.registerCommand('agentDeck.togglePercentMode', () => this.settings.togglePercentMode()),
      vscode.commands.registerCommand('agentDeck.snoozeAlerts', async (duration?: unknown) => {
        try {
          return await this.dashboard.toggleAlertSnooze(duration);
        } catch {
          if (!this.disposed) void vscode.window.showWarningMessage('AgentDeck could not change alert mute or snooze. Try again.');
        }
      }),
      vscode.commands.registerCommand('agentDeck.switchAccount', (target?: unknown) => this.accounts.switchAccount(target)),
      vscode.commands.registerCommand('agentDeck.showDiagnostics', () => this.showDiagnostics()),
      vscode.commands.registerCommand('agentDeck.copilot.signIn', () => this.signInCopilot()),
      vscode.commands.registerCommand('agentDeck.uninstall', () => this.uninstallRegistrations()),
    ];
  }

  private async showDiagnostics() {
    const { version } = this.context.extension.packageJSON as { version?: unknown };
    const report = await collectDiagnostics(
      this.vaults, this.settings, this.lastQuotas,
      typeof version === 'string' ? version : 'unknown',
      this.context.globalState.get('agentDeck.quotaNexusImported', false),
    );
    if (this.disposed) return report;
    if (!this.diagnosticsOutput) {
      this.diagnosticsOutput = vscode.window.createOutputChannel('AgentDeck Diagnostics');
      this.context.subscriptions.push(this.diagnosticsOutput);
    }
    this.diagnosticsOutput.clear();
    this.diagnosticsOutput.appendLine(JSON.stringify(report, null, 2));
    this.diagnosticsOutput.show(true);
    return report;
  }

  private async signInCopilot(): Promise<void> {
    if (!this.settings.copilotEnabled || this.disposed) return;
    try {
      await signInToGitHub();
      if (!this.disposed) await this.scheduler.refreshAfterCurrent();
    } catch {
      if (!this.disposed) void vscode.window.showWarningMessage('AgentDeck could not connect to GitHub. Try again when you are ready to sign in.');
    }
  }

  private async uninstallRegistrations(): Promise<void> {
    const remove = 'Remove Registrations';
    const choice = await vscode.window.showWarningMessage(
      'Remove AgentDeck hooks and user MCP registrations? Hook cleanup includes open local folders.', { modal: true }, remove);
    if (choice !== remove || this.disposed) return;
    const workspaces = vscode.workspace.workspaceFolders?.flatMap(folder => folder.uri.scheme === 'file' ? [folder.uri.fsPath] : []) ?? [];
    try {
      const { removeOwnedRegistrations } = await import('../runtime/registration-cleanup.js');
      const { removed, failures } = await removeOwnedRegistrations(workspaces);
      if (this.disposed) return;
      const status = removed.length ? `Removed AgentDeck registrations from ${removed.length} configuration files.` :
        'No AgentDeck registrations were removed.';
      if (failures.length) {
        failures.forEach(message => this.output.appendLine(message));
        this.output.show(true);
        void vscode.window.showWarningMessage(`${status} Some configurations could not be updated. See the AgentDeck output.`);
        return;
      }
      void vscode.window.showInformationMessage(status);
    } catch {
      if (!this.disposed) void vscode.window.showErrorMessage('AgentDeck could not remove registrations. Check your configuration and try again.');
    }
  }
}

export function activate(context: vscode.ExtensionContext): SmokeApi | undefined {
  return new AgentDeckApp(context).start();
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
