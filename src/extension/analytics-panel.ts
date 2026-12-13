import * as vscode from 'vscode';
import { AccountIndexStore } from '../runtime/accounts/index-store';
import { AdviceFeedbackStore, AdviceOrchestrator, type ByokSecretProvider } from '../runtime/analytics/advice';
import { UsageAnalyticsCoordinator } from '../runtime/analytics/coordinator';
import { SvgArtifactExporter } from '../runtime/analytics/exporter';
import { UsageInsightEngine } from '../runtime/analytics/insights';
import { MilestoneEvaluator } from '../runtime/analytics/milestones';
import { AnalyticsArchiveStore } from '../runtime/analytics/portable-archive';
import { CrossProviderProjectAggregator } from '../runtime/analytics/project-aggregator';
import { AccountOwnershipResolver } from '../runtime/analytics/project-identity';
import { AnalyticsQuotaEvidence } from '../runtime/analytics/quota-evidence';
import { createUsageAnalyticsRegistry } from '../runtime/analytics/registry';
import { AnalyticsStateStore } from '../runtime/analytics/state';
import { agentDeckHome } from '../runtime/paths';
import { multiAccountProviders, type AccountSummary, type MultiAccountProvider } from '../shared/accounts';
import type { AnalyticsCapabilities, AnalyticsPreferencesPatch, ExportOptions, IndexedAnalyticsProvider, ProviderAnalyticsSnapshot } from '../shared/analytics';
import type { AdviceFeedbackVerdict } from '../shared/analytics-insights';
import type { OverlapPolicy, PortableUsageEntry } from '../shared/analytics-portable';
import { isImplementedAnalyticsTab, type ClaudeResumeTarget, type ImplementedAnalyticsTab } from '../shared/analytics-rpc';
import { defaultAnalyticsPreferences } from '../shared/analytics-preferences';
import { DEFAULT_PROVIDER_ORDER, type Provider } from '../shared/providers';
import { parseAnalyticsOpenTarget, parseAnalyticsWebviewMessage,
  type AnalyticsExtensionToWebview, type AnalyticsOpenTarget } from '../shared/rpc';
import { ConversationViewer } from './conversation-viewer';
import { ClaudeResume } from './claude-resume';
import { GitHubHeatmapPublisher } from './github-publish';
import { AnalyticsMaintenanceController, type AnalyticsMutationEvent } from './analytics-maintenance';
import type { AnalyticsBackgroundIndexMode } from './settings';
import { indexedAnalyticsProviders } from '../runtime/analytics/maintenance';

export const analyticsViewType = 'agentDeck.usageAnalytics';
const title = 'AgentDeck: Usage Analytics';
const refreshIntervalMs = 60_000;
const unknownCapabilities: AnalyticsCapabilities = {
  tokens: false, costs: false, sessions: false, projects: false, content: false, branches: false, quotaHistory: false,
};

type AnalyticsReader = Pick<UsageAnalyticsCoordinator, 'hydrate' | 'snapshot' | 'refresh' | 'invalidate' | 'cancel' | 'dispose'>;
type RefreshReason = 'automatic' | 'manual' | 'projection';

interface PanelSession {
  panel: vscode.WebviewPanel;
  reader: AnalyticsReader;
  provider: Provider | 'compare';
  tab: ImplementedAnalyticsTab;
  accountId: string;
  preferredAccountId: string;
  accounts: Record<MultiAccountProvider, AccountSummary[]>;
  accountRead?: symbol;
  quotaRead?: symbol;
  weeklyRead?: symbol;
  inventoryRead?: symbol;
  preferencesLoaded?: boolean;
  preferences: ReturnType<typeof defaultAnalyticsPreferences>;
  disposables: vscode.Disposable[];
  visible: boolean;
  ready: boolean;
  revision: number;
  pricingRevision: number;
  pass?: AbortController;
  timer?: NodeJS.Timeout;
}

export class AnalyticsPanel implements vscode.WebviewPanelSerializer, vscode.Disposable {
  private session: PanelSession | undefined;
  private preferenceWrites = Promise.resolve();
  private readonly maintenance: Pick<AnalyticsMaintenanceController, 'inventory' | 'refreshPricing' | 'rebuildIndex' | 'clearDerivedData'>;
  private readonly ownedMaintenance?: AnalyticsMaintenanceController;
  private readonly advice: AdviceOrchestrator;
  private readonly adviceFeedback: AdviceFeedbackStore;
  private readonly insights: UsageInsightEngine;
  private readonly exporter: SvgArtifactExporter;
  private readonly milestones: MilestoneEvaluator;
  private readonly githubPublisher: GitHubHeatmapPublisher;
  private readonly archiveStore: AnalyticsArchiveStore;
  private readonly ownership: AccountOwnershipResolver;
  private readonly crossProjects = new CrossProviderProjectAggregator();
  private readonly secrets: ByokSecretProvider;

  constructor(private readonly extensionUri: vscode.Uri, private readonly enabled: () => boolean,
    private readonly createReader: () => AnalyticsReader = () => new UsageAnalyticsCoordinator(createUsageAnalyticsRegistry()),
    private readonly state: Pick<AnalyticsStateStore, 'preferences' | 'updatePreferences'> = new AnalyticsStateStore(),
    private readonly readAccounts: (provider: MultiAccountProvider) => Promise<AccountSummary[]> =
      async provider => (await new AccountIndexStore(agentDeckHome(), provider).list()).accounts,
    private readonly evidence: Pick<AnalyticsQuotaEvidence, 'historyFor' | 'weeklyFor'> = new AnalyticsQuotaEvidence(),
    private readonly conversations: Pick<ConversationViewer, 'open' | 'cancel' | 'dispose'> = new ConversationViewer(),
    private readonly resumes: Pick<ClaudeResume, 'open' | 'cancel'> = new ClaudeResume(),
    maintenance?: Pick<AnalyticsMaintenanceController, 'inventory' | 'refreshPricing' | 'rebuildIndex' | 'clearDerivedData'>,
    private readonly backgroundIndexMode: () => AnalyticsBackgroundIndexMode = () => 'whenExplorerOpen',
    private readonly onVisibilityChange: (visible: boolean) => void = () => undefined,
    secrets?: ByokSecretProvider,
    advice?: AdviceOrchestrator,
    adviceFeedback?: AdviceFeedbackStore,
    insights?: UsageInsightEngine,
    exporter?: SvgArtifactExporter,
    milestones?: MilestoneEvaluator,
    githubPublisher?: GitHubHeatmapPublisher) {
    this.secrets = secrets ?? emptySecretProvider;
    this.advice = advice ?? new AdviceOrchestrator(this.secrets);
    this.adviceFeedback = adviceFeedback ?? new AdviceFeedbackStore();
    this.insights = insights ?? new UsageInsightEngine();
    this.exporter = exporter ?? new SvgArtifactExporter();
    this.milestones = milestones ?? new MilestoneEvaluator();
    this.githubPublisher = githubPublisher ?? new GitHubHeatmapPublisher();
    this.archiveStore = new AnalyticsArchiveStore();
    this.ownership = new AccountOwnershipResolver();
    if (maintenance) {
      this.maintenance = maintenance;
    } else {
      this.ownedMaintenance = new AnalyticsMaintenanceController(
        enabled, undefined, undefined, undefined, event => this.handleMutation(event), undefined, this.secrets);
      this.maintenance = this.ownedMaintenance;
    }
  }

  reconfigureBackgroundIndex(): void {
    const session = this.session;
    if (!session) return;
    if (this.backgroundIndexMode() === 'off') {
      clearTimeout(session.timer);
      delete session.timer;
    } else if (session.ready && this.isVisible(session) && !session.pass && session.preferences.autoRefreshExplorer) {
      this.startRefresh(session);
    }
  }

  handleMutation(event: AnalyticsMutationEvent): void {
    const session = this.session;
    if (!session) return;
    const affected = new Set<Provider | 'compare'>(event.providers ?? []);
    if (event.cancelOnly) {
      if (affected.has(session.provider)) this.stopRefresh(session);
      for (const provider of event.providers ?? []) session.reader.cancel(provider);
      return;
    }
    if (affected.has(session.provider)) this.stopRefresh(session);
    for (const provider of event.providers ?? []) session.reader.invalidate(provider);
    if (event.providers?.length) session.pricingRevision++;
    if (event.preferencesChanged) {
      void this.state.preferences().then(preferences => {
        if (this.session !== session) return;
        session.preferences = preferences;
        session.preferencesLoaded = true;
        this.post(session, { type: 'analytics:preferences', preferences });
        if (session.tab === 'settings') this.loadInventory(session);
        if (affected.has(session.provider) && this.isVisible(session)) this.startRefresh(session, 'projection');
      }, () => undefined);
      return;
    }
    if (event.adviceChanged) {
      this.advice.invalidateConsent();
      if (session.tab === 'insights') this.loadAdviceState(session);
    }
    if (session.tab === 'settings') this.loadInventory(session);
    if (affected.has(session.provider) && this.isVisible(session)) this.startRefresh(session, 'projection');
  }

  open(input?: unknown): void {
    if (!this.enabled()) return;
    const target = parseAnalyticsOpenTarget(input ?? {});
    if (!target) return;
    if (this.session) {
      if (target.provider) this.selectProvider(this.session, target.provider, target.accountId);
      if (isImplementedAnalyticsTab(target.tab)) this.selectTab(this.session, target.tab);
      this.session.panel.reveal(this.session.panel.viewColumn);
      return;
    }
    const panel = vscode.window.createWebviewPanel(analyticsViewType, title, vscode.ViewColumn.Active,
      { retainContextWhenHidden: false });
    this.attach(panel, target);
  }

  async deserializeWebviewPanel(panel: vscode.WebviewPanel, input: unknown): Promise<void> {
    if (!this.enabled() || this.session) {
      panel.dispose();
      return;
    }
    this.attach(panel, parseAnalyticsOpenTarget(input) ?? {});
  }

  dispose(): void {
    this.conversations.dispose();
    this.resumes.cancel();
    this.ownedMaintenance?.dispose();
    const session = this.session;
    if (!session) return;
    this.release(session);
    session.panel.dispose();
  }

  async exportPortableBackup(scope: 'overall' | 'project' = 'overall', projectKey?: string): Promise<void> {
    if (!this.enabled()) return;
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(`agentdeck-analytics-${scope}-backup.json`),
      filters: { JSON: ['json'] },
    });
    if (!uri) return;
    try {
      const origin = await this.archiveStore.originId();
      const myAccountKeys = await this.ownership.resolveMyAccountKeys();
      const liveEntries = this.session ? this.collectPortableEntries(this.session, origin, myAccountKeys) : [];
      const imported = await this.archiveStore.loadImported();
      const entries = [...liveEntries, ...imported.entries];
      const result = scope === 'project' && projectKey
        ? await this.archiveStore.exportProject({ projectKey, label: projectKey.split(':').pop() ?? 'project' }, entries, uri.fsPath, imported.bucketFallbacks)
        : await this.archiveStore.exportOverall(entries, uri.fsPath, imported.bucketFallbacks);
      const message = `Exported ${result.bundle.entries.length} portable analytics entries (${result.bytesWritten.toLocaleString()} bytes).`;
      if (this.session && this.isVisible(this.session)) {
        this.post(this.session, { type: 'analytics:feedback', scope: 'export', level: 'info', message });
      } else {
        void vscode.window.showInformationMessage(message);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not export portable analytics backup.';
      if (this.session && this.isVisible(this.session)) {
        this.post(this.session, { type: 'analytics:feedback', scope: 'export', level: 'warn', message });
      } else {
        void vscode.window.showWarningMessage(message);
      }
    }
  }

  async importPortableBackup(): Promise<void> {
    if (!this.enabled()) return;
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: false,
      filters: { JSON: ['json'] },
      openLabel: 'Preview Portable Backup',
    });
    const target = uris?.[0];
    if (!target) return;
    try {
      const bundle = await this.archiveStore.readBundleFile(target.fsPath);
      const myAccountKeys = await this.ownership.resolveMyAccountKeys();
      const origin = await this.archiveStore.originId();
      const liveEntries = this.session ? this.collectPortableEntries(this.session, origin, myAccountKeys) : [];
      const preview = await this.archiveStore.previewImport(bundle, myAccountKeys, liveEntries);
      if (this.session && this.isVisible(this.session)) {
        this.post(this.session, { type: 'analytics:importPreview', preview });
        return;
      }
      const confirm = 'Import Backup';
      const choice = await vscode.window.showWarningMessage(
        `Import portable backup? +${preview.addedCells} added, ${preview.updatedCells} updated, ${preview.skippedDuplicates} duplicates skipped, ${preview.skippedForeignAccountCells} foreign skipped.`,
        { modal: true },
        confirm,
      );
      if (choice !== confirm) return;
      await this.archiveStore.commitImport(preview.importSealId, 'keep-higher');
      void vscode.window.showInformationMessage(`Imported ${preview.addedCells} new and ${preview.updatedCells} updated analytics entries.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not preview portable analytics backup.';
      if (this.session && this.isVisible(this.session)) {
        this.post(this.session, { type: 'analytics:feedback', scope: 'export', level: 'warn', message });
      } else {
        void vscode.window.showWarningMessage(message);
      }
    }
  }

  private attach(panel: vscode.WebviewPanel, target: AnalyticsOpenTarget): void {
    const media = vscode.Uri.joinPath(this.extensionUri, 'media', 'analytics');
    const webview = panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: [media] };
    const session: PanelSession = {
      panel, reader: this.createReader(), provider: target.provider ?? 'codex',
      tab: isImplementedAnalyticsTab(target.tab) ? target.tab : 'today',
      accountId: 'all', preferredAccountId: target.accountId ?? 'all',
      accounts: { codex: [], claude: [], antigravity: [] }, preferences: defaultAnalyticsPreferences(),
      disposables: [], visible: panel.visible, ready: false, revision: 0, pricingRevision: 0,
    };
    this.session = session;
    if (panel.visible) this.onVisibilityChange(true);
    session.disposables = [
      panel.onDidDispose(() => this.release(session)),
      panel.onDidChangeViewState(() => {
        if (session.visible === panel.visible) return;
        session.visible = panel.visible;
        this.onVisibilityChange(panel.visible);
        if (panel.visible) {
          if (session.ready) {
            this.loadAccounts(session);
            if (session.tab === 'settings') this.loadInventory(session);
            this.startRefresh(session);
          }
        } else {
          this.cancelSessionActions();
          delete session.accountRead;
          delete session.quotaRead;
          delete session.weeklyRead;
          delete session.inventoryRead;
          this.stopRefresh(session);
        }
      }),
      webview.onDidReceiveMessage((input: unknown) => this.receive(session, input)),
    ];
    const script = webview.asWebviewUri(vscode.Uri.joinPath(media, 'analytics.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(media, 'analytics.css'));
    webview.html = analyticsHtml(webview.cspSource, script.toString(), style.toString());
  }

  private release(session: PanelSession): void {
    if (this.session !== session) return;
    this.session = undefined;
    this.onVisibilityChange(false);
    this.cancelSessionActions();
    this.stopRefresh(session);
    session.reader.dispose();
    for (const disposable of session.disposables) disposable.dispose();
  }

  private receive(session: PanelSession, input: unknown): void {
    if (!this.isVisible(session)) return;
    const request = parseAnalyticsWebviewMessage(input);
    if (!request) return;
    if (request.type === 'analytics:ready') {
      session.ready = true;
      this.sendInit(session);
      this.loadAccounts(session);
      if (session.tab === 'settings') this.loadInventory(session);
      if (session.tab === 'insights') this.loadAdviceState(session);
      this.startRefresh(session);
      return;
    }
    if (!session.ready) return;
    if (request.type === 'analytics:selectProvider') {
      this.selectProvider(session, request.provider);
    }
    if (request.type === 'analytics:selectAccount' && request.provider === session.provider) {
      this.selectAccount(session, request.accountId);
    }
    if (request.type === 'analytics:selectTab' && isImplementedAnalyticsTab(request.tab)) {
      this.selectTab(session, request.tab);
    }
    if (request.type === 'analytics:openConversation' && request.provider === 'claude') {
      this.openConversation(session, request.sessionKey);
    }
    if (request.type === 'analytics:resumeSession') {
      this.resumeSession(session, request.sessionKey, request.target);
    }
    if (request.type === 'analytics:patchPreferences' && canPatchPreferences(session, request.patch)) {
      this.patchPreferences(session, request.patch);
    }
    if (request.type === 'analytics:refreshPricing' && session.tab === 'settings') {
      this.refreshPricing(session);
    }
    if (request.type === 'analytics:configureByokKey' && (session.tab === 'insights' || session.tab === 'settings')) {
      this.configureByokKey(session);
    }
    if (request.type === 'analytics:prepareAdvice' && session.tab === 'insights' && request.provider === session.provider) {
      this.prepareAdvice(session, request.provider, request.mode, request.includePromptSamples);
    }
    if (request.type === 'analytics:sendAdvice' && session.tab === 'insights') {
      this.sendAdvice(session, request.sealId);
    }
    if (request.type === 'analytics:feedbackAdvice' && session.tab === 'insights') {
      this.recordAdviceFeedback(session, request.adviceId, request.verdict, request.snoozeDays);
    }
    if (request.type === 'analytics:previewExport' && session.tab === 'export') {
      this.previewExport(session, request.options);
    }
    if (request.type === 'analytics:saveExport' && session.tab === 'export') {
      this.saveExport(session, request.previewId);
    }
    if (request.type === 'analytics:publishGitHub' && session.tab === 'export') {
      this.publishGitHub(session, request.previewId, `${request.owner}/${request.repo}`, request.branch, request.path);
    }
    if (request.type === 'analytics:exportBackup' && (session.tab === 'export' || session.tab === 'settings')) {
      void this.exportPortableBackup(request.scope, request.projectKey);
    }
    if (request.type === 'analytics:previewImportBackup' && (session.tab === 'export' || session.tab === 'settings')) {
      void this.importPortableBackup();
    }
    if (request.type === 'analytics:commitImportBackup' && (session.tab === 'export' || session.tab === 'settings')) {
      this.commitImportBackup(session, request.importSealId, request.overlapPolicy);
    }
    if (request.type === 'analytics:dataAction' && session.tab === 'settings' &&
        (request.action === 'rebuildIndex' || request.action === 'clearAdvice' || request.action === 'clearByokKey' ||
          request.action === 'clearImportedBackups' || request.action === 'resetUi' || request.action === 'clearAllDerived')) {
      this.runDataAction(session, request.action, request.provider);
    }
    if (request.type === 'analytics:refresh' && (!request.provider || request.provider === session.provider)) {
      this.loadAccounts(session);
      this.startRefresh(session, 'manual');
    }
    if (request.type === 'analytics:cancelIndexing' && (!request.provider || request.provider === session.provider)) {
      this.stopRefresh(session);
      this.post(session, { type: 'analytics:feedback', scope: 'indexing', level: 'info', message: 'Indexing paused.' });
    }
  }

  private isVisible(session: PanelSession): boolean {
    return this.session === session && session.panel.visible && this.enabled();
  }

  private openConversation(session: PanelSession, sessionKey: string): void {
    const permitted = () => this.canUseClaudeSession(session, sessionKey);
    if (!permitted()) return;
    void this.conversations.open(sessionKey, permitted).then(result => {
      if (!permitted() || result === 'opened' || result === 'cancelled') return;
      this.post(session, { type: 'analytics:feedback', scope: 'conversation', level: 'warn',
        message: result === 'unavailable' ? 'No readable conversation rounds are available for this session.' :
          'The Claude conversation could not be read.' });
    });
  }

  private resumeSession(session: PanelSession, sessionKey: string, target: ClaudeResumeTarget): void {
    const permitted = () => this.canUseClaudeSession(session, sessionKey);
    if (!permitted()) return;
    void this.resumes.open(sessionKey, target, permitted).then(message => {
      if (message && permitted()) this.post(session, { type: 'analytics:feedback', scope: 'resume', level: 'warn', message });
    });
  }

  private canUseClaudeSession(session: PanelSession, sessionKey: string): boolean {
    return this.isVisible(session) && session.provider === 'claude' && session.tab === 'sessions' &&
      Boolean(session.reader.snapshot('claude')?.sessionRows?.some(row => row.sessionKey === sessionKey));
  }

  private cancelSessionActions(): void {
    this.conversations.cancel();
    this.resumes.cancel();
  }

  private patchPreferences(session: PanelSession, patch: AnalyticsPreferencesPatch): void {
    this.preferenceWrites = this.preferenceWrites.then(async () => {
      const preferences = await this.state.updatePreferences(patch);
      if (this.session !== session) return;
      const reproject = affectedProvidersForPatch(patch);
      const reprojectActive = session.provider !== 'compare' && reproject.includes(session.provider as IndexedAnalyticsProvider);
      if (reprojectActive) this.stopRefresh(session);
      for (const provider of reproject) session.reader.invalidate(provider);
      if (patch.customModelPricingJson !== undefined || patch.claudePricingBackend !== undefined) session.pricingRevision++;
      if (patch.advice) this.advice.invalidateConsent();
      session.preferences = preferences;
      session.preferencesLoaded = true;
      if (patch.enableAchievements) {
        void this.syncMilestones(session);
      }
      if (!preferences.autoRefreshExplorer) {
        clearTimeout(session.timer);
        delete session.timer;
      }
      this.post(session, { type: 'analytics:preferences', preferences });
      if (reprojectActive) this.startRefresh(session, 'projection');
      else if (patch.showWeeklyEquivalentValue !== undefined) this.loadWeeklyValue(session);
      if (session.tab === 'settings') this.loadInventory(session);
    }).catch(() => {
      this.post(session, { type: 'analytics:preferences', preferences: session.preferences });
      this.post(session, { type: 'analytics:feedback', scope: 'settings', level: 'warn',
        message: 'Analytics preferences could not be saved.' });
    });
  }

  private refreshPricing(session: PanelSession): void {
    void this.maintenance.refreshPricing(false).then(outcome => {
      if (!this.isVisible(session)) return;
      this.post(session, { type: 'analytics:feedback', scope: 'pricing', level: outcome.level, message: outcome.message });
      if (session.tab === 'settings') this.loadInventory(session);
    });
  }

  private runDataAction(session: PanelSession,
    action: 'rebuildIndex' | 'clearAdvice' | 'clearByokKey' | 'clearImportedBackups' | 'resetUi' | 'clearAllDerived',
    provider?: Provider): void {
    const task = action === 'rebuildIndex'
      ? this.maintenance.rebuildIndex(provider ?? 'all', {
        onProgress: (target, progress) => {
          if (this.isVisible(session) && session.provider === target) {
            this.post(session, { type: 'analytics:progress', provider: target, progress });
          }
        },
      })
      : this.maintenance.clearDerivedData(
        action === 'resetUi' ? 'resetUi'
          : action === 'clearAdvice' ? 'clearAdvice'
            : action === 'clearByokKey' ? 'clearByokKey'
              : action === 'clearImportedBackups' ? 'clearImportedBackups'
                : 'all',
        provider, false);
    void task.then(outcome => {
      if (!this.isVisible(session)) return;
      this.post(session, { type: 'analytics:feedback', scope: 'maintenance', level: outcome.level, message: outcome.message });
      if (session.tab === 'settings') this.loadInventory(session);
      if (action === 'clearAdvice' || action === 'clearByokKey') {
        this.advice.invalidateConsent();
        if (session.tab === 'insights') this.loadAdviceState(session);
      }
    });
  }

  private configureByokKey(session: PanelSession): void {
    void Promise.resolve(vscode.window.showInputBox({
      password: true,
      ignoreFocusOut: true,
      prompt: 'Enter BYOK API key (stored exclusively in VS Code SecretStorage; never written to ~/.agentdeck/analytics/)',
      placeHolder: 'sk-...',
    })).then(async value => {
      if (value === undefined || !this.isVisible(session)) return;
      const trimmed = value.trim();
      if (!trimmed) {
        await this.secrets.delete();
        this.advice.invalidateConsent();
        this.post(session, { type: 'analytics:feedback', scope: 'advice', level: 'info', message: 'BYOK API key cleared.' });
      } else {
        await this.secrets.set(trimmed);
        this.advice.invalidateConsent();
        this.post(session, { type: 'analytics:feedback', scope: 'advice', level: 'info', message: 'BYOK API key saved in VS Code SecretStorage.' });
      }
      this.loadAdviceState(session);
    }, () => {
      if (this.isVisible(session)) {
        this.post(session, { type: 'analytics:feedback', scope: 'advice', level: 'warn', message: 'Could not update BYOK API key.' });
      }
    });
  }

  private loadAdviceState(session: PanelSession): void {
    if (!session.ready || !this.isVisible(session)) return;
    void Promise.all([this.advice.hasApiKey(), this.adviceFeedback.summary()]).then(([hasApiKey, feedback]) => {
      if (this.isVisible(session)) {
        this.post(session, { type: 'analytics:adviceState', hasApiKey, feedback });
      }
    }, () => undefined);
  }

  private prepareAdvice(session: PanelSession, provider: Provider, mode: 'advice' | 'optimizer',
    includePromptSamples: boolean): void {
    const snapshot = session.reader.snapshot(provider);
    if (!snapshot) {
      this.post(session, { type: 'analytics:feedback', scope: 'advice', level: 'warn',
        message: 'Wait for analytics data to load before previewing a BYOK request.' });
      return;
    }
    try {
      const report = this.insights.analyze(snapshot, {
        period: '30d',
        timeZone: session.preferences.timeZone,
        preferences: session.preferences,
      });
      const preview = this.advice.prepare({
        provider, mode, includePromptSamples, report, preferences: session.preferences, sourceRevision: session.revision,
      });
      this.post(session, { type: 'analytics:advicePreview', ...preview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not prepare BYOK advice preview.';
      this.post(session, { type: 'analytics:feedback', scope: 'advice', level: 'warn', message });
    }
  }

  private sendAdvice(session: PanelSession, sealId: string): void {
    void this.advice.send(sealId, session.preferences, session.revision).then(result => {
      if (!this.isVisible(session)) return;
      this.post(session, { type: 'analytics:adviceResult', ...result });
      if (result.status === 'ok') {
        this.post(session, { type: 'analytics:feedback', scope: 'advice', level: 'info',
          message: `Received ${result.recommendations?.length ?? 0} BYOK recommendations.` });
      }
    });
  }

  private recordAdviceFeedback(session: PanelSession, adviceId: string, verdict: AdviceFeedbackVerdict, snoozeDays?: number): void {
    if (session.provider === 'compare') return;
    const snapshot = session.reader.snapshot(session.provider);
    const report = snapshot ? this.insights.analyze(snapshot, { period: '30d', timeZone: session.preferences.timeZone }) : undefined;
    void this.adviceFeedback.record({
      adviceId,
      provider: session.provider,
      category: 'workflow',
      verdict,
      ...(snoozeDays !== undefined && { snoozeDays }),
      ...(report?.claudeEfficiency && {
        baselineCostPerTurn: report.claudeEfficiency.costPerMessageUsd,
        baselineCacheHitRatio: report.claudeEfficiency.cacheHitRatio,
      }),
    }).then(async feedback => {
      if (!this.isVisible(session)) return;
      const hasApiKey = await this.advice.hasApiKey();
      if (!this.isVisible(session)) return;
      this.post(session, { type: 'analytics:adviceState', hasApiKey, feedback });
      this.post(session, { type: 'analytics:feedback', scope: 'advice', level: 'info', message: 'Recorded advice feedback.' });
    }, () => undefined);
  }

  private previewExport(session: PanelSession, options: ExportOptions): void {
    const snapshots = this.collectLoadedSnapshots(session);
    const sealed = this.exporter.preview({
      snapshots,
      options,
      preferences: session.preferences,
      dataRevision: session.revision,
      pricingRevision: session.pricingRevision,
    });
    this.post(session, {
      type: 'analytics:exportPreview',
      previewId: sealed.previewId,
      format: sealed.format,
      content: sealed.content,
      dataRevision: sealed.dataRevision,
      pricingRevision: sealed.pricingRevision,
    });
  }

  private saveExport(session: PanelSession, previewId: string): void {
    const sealed = this.exporter.getSealed(previewId, session.revision, session.pricingRevision);
    if (!sealed) {
      this.post(session, {
        type: 'analytics:feedback', scope: 'export', level: 'warn',
        message: 'Export preview is stale because analytics data or pricing changed. Generate a fresh preview before saving.',
      });
      return;
    }
    const ext = sealed.suggestedFileName.split('.').pop() ?? 'svg';
    void Promise.resolve(vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(sealed.suggestedFileName),
      filters: { [ext.toUpperCase()]: [ext] },
    })).then(async uri => {
      if (!uri || !this.isVisible(session)) return;
      try {
        const result = await this.exporter.save(previewId, uri.fsPath, session.revision, session.pricingRevision);
        if (!this.isVisible(session)) return;
        this.post(session, {
          type: 'analytics:feedback', scope: 'export', level: 'info',
          message: `Saved ${result.bytesWritten.toLocaleString()} bytes (${result.format}).`,
        });
      } catch (error) {
        if (!this.isVisible(session)) return;
        const message = error instanceof Error ? error.message : 'Could not save the export file.';
        this.post(session, { type: 'analytics:feedback', scope: 'export', level: 'warn', message });
      }
    });
  }

  private publishGitHub(session: PanelSession, previewId: string, repo: string, branch: string, path: string): void {
    const sealed = this.exporter.getSealed(previewId, session.revision, session.pricingRevision);
    if (!sealed) {
      this.post(session, {
        type: 'analytics:feedback', scope: 'export', level: 'warn',
        message: 'Export preview is stale. Generate a fresh preview before publishing to GitHub.',
      });
      return;
    }
    void this.githubPublisher.publish(sealed, { repo, branch, path }).then(result => {
      if (!this.isVisible(session)) return;
      this.post(session, {
        type: 'analytics:feedback',
        scope: 'export',
        level: result.status === 'published' ? 'info' : 'warn',
        message: result.message,
      });
    });
  }

  private collectLoadedSnapshots(session: PanelSession): ProviderAnalyticsSnapshot[] {
    const snapshots: ProviderAnalyticsSnapshot[] = [];
    for (const provider of DEFAULT_PROVIDER_ORDER) {
      const snap = session.reader.snapshot(provider);
      if (snap) snapshots.push(snap);
    }
    return snapshots;
  }

  private commitImportBackup(session: PanelSession, importSealId: string, overlapPolicy?: OverlapPolicy): void {
    void this.archiveStore.commitImport(importSealId, overlapPolicy ?? 'keep-higher').then(preview => {
      if (!this.isVisible(session)) return;
      this.post(session, {
        type: 'analytics:feedback',
        scope: 'export',
        level: 'info',
        message: `Imported portable backup (+${preview.addedCells} added, ${preview.updatedCells} updated, ${preview.skippedDuplicates} duplicates skipped).`,
      });
      if (session.tab === 'settings') this.loadInventory(session);
      if (session.provider === 'compare') this.loadCrossProjects(session);
    }, error => {
      if (!this.isVisible(session)) return;
      const message = error instanceof Error ? error.message : 'Could not commit portable backup import.';
      this.post(session, { type: 'analytics:feedback', scope: 'export', level: 'warn', message });
    });
  }

  private collectPortableEntries(session: PanelSession, originId: string, myAccountKeys: ReadonlySet<string>): PortableUsageEntry[] {
    const entries: PortableUsageEntry[] = [];
    for (const snapshot of this.collectLoadedSnapshots(session)) {
      const ownerAccountKey = [...myAccountKeys].find(key => key.startsWith(`${snapshot.provider}:`)) ?? 'unattributed';
      for (const [utcBucket, bucket] of Object.entries(snapshot.buckets ?? {})) {
        const model = Object.keys(bucket.byModel)[0] ?? 'unknown';
        const projectHandles = Object.entries(bucket.byProjectHandle ?? {}).filter(([, value]) => value.tokens > 0);
        if (projectHandles.length > 0) {
          for (const [handle, slice] of projectHandles) {
            const label = slice.label || handle;
            entries.push({
              entryDigest: AccountOwnershipResolver.entryDigest(snapshot.provider, `${utcBucket}:${model}:${handle}`),
              ownerAccountKey, originId, provider: snapshot.provider, utcBucket, model,
              projectKey: handle, projectLabel: label,
              turns: slice.turns, sessions: 1,
              inputTokens: slice.tokens, outputTokens: 0, cacheReadTokens: 0,
              pricedTokens: slice.pricedTokens ?? slice.tokens, totalTokens: slice.tokens, costUsd: slice.costUsd,
            });
          }
          continue;
        }
        if (bucket.totalTokens <= 0) continue;
        entries.push({
          entryDigest: AccountOwnershipResolver.entryDigest(snapshot.provider, `${utcBucket}:${model}`),
          ownerAccountKey, originId, provider: snapshot.provider, utcBucket, model,
          projectKey: 'unattributed', projectLabel: 'Unattributed',
          turns: bucket.turns, sessions: 1,
          inputTokens: bucket.inputTokens, outputTokens: bucket.outputTokens, cacheReadTokens: bucket.cacheReadTokens,
          ...(bucket.cacheWrite5mTokens ? { cacheWrite5mTokens: bucket.cacheWrite5mTokens } : {}),
          ...(bucket.cacheWrite1hTokens ? { cacheWrite1hTokens: bucket.cacheWrite1hTokens } : {}),
          ...(bucket.reasoningTokens ? { reasoningTokens: bucket.reasoningTokens } : {}),
          pricedTokens: bucket.pricedTokens, totalTokens: bucket.totalTokens, costUsd: bucket.costUsd,
        });
      }
    }
    return entries;
  }

  private loadCrossProjects(session: PanelSession): void {
    if (!session.ready || !this.isVisible(session)) return;
    void Promise.all([
      this.archiveStore.originId(),
      this.ownership.resolveMyAccountKeys(),
      this.archiveStore.loadImported(),
    ]).then(([originId, myAccountKeys, imported]) => {
      if (!this.isVisible(session) || session.provider !== 'compare') return;
      const liveEntries = this.collectPortableEntries(session, originId, myAccountKeys);
      const projects = this.crossProjects.aggregate({
        myEntries: [...liveEntries, ...imported.entries],
        myFallbacks: imported.bucketFallbacks,
        myAccountKeys,
      });
      this.post(session, { type: 'analytics:crossProjects', projects });
    }, () => undefined);
  }

  private async syncMilestones(session: PanelSession): Promise<void> {
    if (!session.preferences.enableAchievements) return;
    for (const snapshot of this.collectLoadedSnapshots(session)) {
      await this.milestones.evaluate(snapshot, { enabled: true, timeZone: session.preferences.timeZone }).catch(() => undefined);
    }
  }

  private loadInventory(session: PanelSession): void {
    if (!session.ready || !this.isVisible(session)) return;
    const read = Symbol();
    session.inventoryRead = read;
    void this.maintenance.inventory().then(entries => {
      if (session.inventoryRead === read && this.isVisible(session)) {
        this.post(session, { type: 'analytics:inventory', entries });
      }
    }, () => {
      if (session.inventoryRead === read && this.isVisible(session)) {
        this.post(session, { type: 'analytics:feedback', scope: 'inventory', level: 'warn',
          message: 'Local data inventory could not be read.' });
      }
    });
  }

  private selectProvider(session: PanelSession, provider: Provider | 'compare', accountId?: string): void {
    const changed = session.provider !== provider;
    if (!changed && accountId === undefined) return;
    if (changed) {
      this.cancelSessionActions();
      this.stopRefresh(session);
    }
    session.provider = provider;
    session.preferredAccountId = provider === 'compare' ? 'all' : (accountId ?? 'all');
    session.accountId = provider === 'compare' ? 'all' : (this.hasAccount(session, session.preferredAccountId) ? session.preferredAccountId : 'all');
    this.post(session, { type: 'analytics:navigate', provider, accountId: session.accountId });
    if (provider === 'compare') {
      this.post(session, { type: 'analytics:compare', compare: { providers: this.collectLoadedSnapshots(session) } });
      this.loadCrossProjects(session);
      return;
    }
    const cached = session.reader.snapshot(provider);
    if (cached) this.sendSnapshot(session, cached);
    this.loadAccounts(session);
    if (changed) this.startRefresh(session);
  }

  private hasAccount(session: PanelSession, accountId: string): boolean {
    const provider = multiAccountProviders.find(candidate => candidate === session.provider);
    return accountId === 'all' || Boolean(provider && session.accounts[provider].some(account => account.accountId === accountId));
  }

  private selectAccount(session: PanelSession, accountId: string): void {
    if (session.provider === 'compare' || !this.hasAccount(session, accountId)) return;
    session.preferredAccountId = accountId;
    session.accountId = accountId;
    this.post(session, { type: 'analytics:navigate', provider: session.provider, accountId });
    this.loadQuotaHistory(session);
    this.loadWeeklyValue(session);
  }

  private selectTab(session: PanelSession, tab: ImplementedAnalyticsTab): void {
    if (tab !== 'sessions') this.cancelSessionActions();
    session.tab = tab;
    this.post(session, { type: 'analytics:navigate', tab });
    if (tab === 'settings') this.loadInventory(session);
    if (tab === 'insights') this.loadAdviceState(session);
    if (tab === 'milestones' && session.preferences.enableAchievements) void this.syncMilestones(session);
    this.loadWeeklyValue(session);
  }

  private loadAccounts(session: PanelSession): void {
    const provider = multiAccountProviders.find(candidate => candidate === session.provider);
    if (!provider || !session.ready || !this.isVisible(session)) return;
    const read = Symbol();
    session.accountRead = read;
    const current = () => session.accountRead === read && session.provider === provider && this.isVisible(session);
    void this.readAccounts(provider).then(accounts => {
      if (!current()) return;
      session.accounts[provider] = accounts;
      const { preferredAccountId } = session;
      session.accountId = this.hasAccount(session, preferredAccountId) ? preferredAccountId : 'all';
      session.preferredAccountId = session.accountId;
      this.post(session, { type: 'analytics:accounts', provider, accounts, activeAccountId: session.accountId });
      this.loadQuotaHistory(session);
      this.loadWeeklyValue(session);
    }).catch(() => {
      if (!current()) return;
      session.preferredAccountId = session.accountId;
      this.post(session, { type: 'analytics:feedback', scope: 'accounts', level: 'warn',
        message: 'Saved accounts could not be loaded.' });
      this.loadQuotaHistory(session);
      this.loadWeeklyValue(session);
    });
  }

  private evidenceScope(session: PanelSession) {
    const provider = multiAccountProviders.find(candidate => candidate === session.provider);
    if (!provider || !session.ready || !this.isVisible(session) || session.accountId !== session.preferredAccountId) return;
    return { provider, accountId: session.accountId };
  }

  private loadQuotaHistory(session: PanelSession): void {
    const scope = this.evidenceScope(session);
    if (!scope) return;
    const read = Symbol();
    session.quotaRead = read;
    const publish = (outcome: Extract<AnalyticsExtensionToWebview, { type: 'analytics:quotaHistory' }>['outcome']) => {
      if (session.quotaRead === read && this.matchesScope(session, scope)) {
        this.post(session, { type: 'analytics:quotaHistory', ...scope, outcome });
      }
    };
    void this.evidence.historyFor(scope.provider, scope.accountId).then(
      samples => publish({ status: 'available', samples }), () => publish({ status: 'unreadable' }));
  }

  private loadWeeklyValue(session: PanelSession): void {
    delete session.weeklyRead;
    const scope = this.evidenceScope(session);
    if (!scope || session.tab !== 'allTime' || !session.preferencesLoaded || !session.preferences.showWeeklyEquivalentValue) return;
    const snapshot = session.reader.snapshot(scope.provider);
    if (!snapshot?.capabilities.tokens) return;
    const read = Symbol();
    session.weeklyRead = read;
    const publish = (outcome: Extract<AnalyticsExtensionToWebview, { type: 'analytics:weeklyValue' }>['outcome']) => {
      if (session.weeklyRead === read && this.matchesScope(session, scope)) {
        this.post(session, { type: 'analytics:weeklyValue', ...scope, outcome });
      }
    };
    void this.evidence.weeklyFor(snapshot, scope.accountId).then(publish, () => publish({ status: 'unreadable' }));
  }

  private matchesScope(session: PanelSession, scope: { provider: Provider; accountId: string }): boolean {
    return this.isVisible(session) && session.provider === scope.provider && session.accountId === scope.accountId &&
      session.preferredAccountId === scope.accountId;
  }

  private sendInit(session: PanelSession): void {
    const snapshots: Partial<Record<Provider, ProviderAnalyticsSnapshot>> = {};
    for (const provider of DEFAULT_PROVIDER_ORDER) {
      const cached = session.reader.snapshot(provider);
      if (cached) snapshots[provider] = cached;
    }
    const capabilities = Object.fromEntries(DEFAULT_PROVIDER_ORDER.map(provider =>
      [provider, snapshots[provider]?.capabilities ?? unknownCapabilities])) as Record<Provider, AnalyticsCapabilities>;
    this.post(session, { type: 'analytics:init', activeProvider: session.provider,
      activeAccountId: session.accountId, activeTab: session.tab, accountsByProvider: session.accounts,
      snapshots, preferences: session.preferences, capabilities });
    if (session.provider === 'compare') this.loadCrossProjects(session);
  }

  private sendSnapshot(session: PanelSession, snapshot: ProviderAnalyticsSnapshot): void {
    this.post(session, { type: 'analytics:snapshot', provider: snapshot.provider, accountId: session.accountId,
      snapshot, dataRevision: ++session.revision });
    this.loadWeeklyValue(session);
  }

  private stopRefresh(session: PanelSession): void {
    clearTimeout(session.timer);
    delete session.timer;
    if (!session.pass) return;
    session.pass.abort();
    delete session.pass;
    if (session.provider !== 'compare') session.reader.cancel(session.provider);
  }

  private startRefresh(session: PanelSession, reason: RefreshReason = 'automatic'): void {
    if (!session.ready || !this.isVisible(session) || session.pass || session.provider === 'compare') return;
    clearTimeout(session.timer);
    delete session.timer;
    const pass = new AbortController();
    session.pass = pass;
    const provider = session.provider;
    const isCurrent = () => this.isVisible(session) && session.pass === pass && session.provider === provider;
    void this.refresh(session, provider, pass.signal, isCurrent, reason).catch(() => {
      if (isCurrent()) this.post(session, { type: 'analytics:feedback', scope: 'indexing', level: 'error',
        message: 'Could not load usage analytics. Try refreshing.' });
    }).finally(() => {
      if (!isCurrent()) return;
      delete session.pass;
      if (session.preferences.autoRefreshExplorer && this.backgroundIndexMode() !== 'off') {
        session.timer = setTimeout(() => this.startRefresh(session), refreshIntervalMs);
      }
    });
  }

  private async refresh(session: PanelSession, provider: Provider, signal: AbortSignal,
    isCurrent: () => boolean, reason: RefreshReason): Promise<void> {
    const preferences = await this.state.preferences();
    if (!isCurrent()) return;
    session.preferences = preferences;
    session.preferencesLoaded = true;
    this.post(session, { type: 'analytics:preferences', preferences });
    if (!session.reader.snapshot(provider)) {
      const cached = await session.reader.hydrate(provider, signal);
      if (!isCurrent()) return;
      if (cached) this.sendSnapshot(session, cached);
    } else {
      this.loadWeeklyValue(session);
    }
    if (reason === 'projection' ||
        (reason === 'automatic' && (!preferences.autoRefreshExplorer || this.backgroundIndexMode() === 'off'))) return;
    const snapshot = await session.reader.refresh(provider, progress => {
      if (isCurrent()) this.post(session, { type: 'analytics:progress', provider, progress });
    });
    if (snapshot && isCurrent()) {
      this.sendSnapshot(session, snapshot);
      this.loadQuotaHistory(session);
    }
  }

  private post(session: PanelSession, message: AnalyticsExtensionToWebview): void {
    if (session.ready && this.isVisible(session)) {
      void Promise.resolve(session.panel.webview.postMessage(message)).catch(() => undefined);
    }
  }
}

const emptySecretProvider: ByokSecretProvider = {
  get: async () => undefined,
  set: async () => undefined,
  delete: async () => undefined,
};

const insightsPreferenceKeys = new Set([
  'enableContentAnalysis', 'calibrateContentFigures', 'showEfficiency', 'showInsights',
  'showUsageDiagnostics', 'showCostliestTurns', 'advice',
]);

const settingsPreferenceKeys = new Set([
  'timeZone', 'displayCurrency', 'costDecimals', 'compactNumbers', 'claudePricingBackend',
  'projectGrouping', 'showWeeklyEquivalentValue', 'autoRefreshExplorer', 'customModelPricingJson',
  'enableAchievements',
  ...insightsPreferenceKeys,
]);

function canPatchPreferences(session: PanelSession, patch: AnalyticsPreferencesPatch): boolean {
  const keys = Object.keys(patch);
  if (!keys.length) return false;
  if (session.tab === 'projects') {
    return (session.provider === 'claude' || session.provider === 'codex') &&
      keys.length === 1 && keys[0] === 'projectGrouping';
  }
  if (session.tab === 'insights') {
    return keys.every(key => insightsPreferenceKeys.has(key));
  }
  if (session.tab === 'milestones') {
    return keys.length === 1 && keys[0] === 'enableAchievements';
  }
  return session.tab === 'settings' && keys.every(key => settingsPreferenceKeys.has(key));
}

function affectedProvidersForPatch(patch: AnalyticsPreferencesPatch): readonly IndexedAnalyticsProvider[] {
  if (patch.customModelPricingJson !== undefined || patch.projectGrouping !== undefined) return indexedAnalyticsProviders;
  if (patch.claudePricingBackend !== undefined || patch.enableContentAnalysis !== undefined ||
      patch.calibrateContentFigures !== undefined) return ['claude'];
  return [];
}

function analyticsHtml(source: string, script: string, style: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${source}; style-src ${source}; img-src ${source} data:;">
  <link rel="stylesheet" href="${style}">
  <title>Usage Analytics</title>
</head>
<body>
  <main>
    <header class="analytics-header">
      <h1>Usage Analytics</h1>
      <div class="analytics-actions">
        <p id="status" role="status">Loading usage analytics…</p>
        <button id="refresh" type="button" disabled>Refresh</button>
        <button id="cancel" type="button" disabled>Pause indexing</button>
      </div>
    </header>
    <div id="providers" role="tablist" aria-label="Usage provider"></div>
    <div id="accounts" role="group" aria-label="Saved accounts" hidden></div>
    <p id="account-scope" hidden></p>
    <section id="provider-panel" role="tabpanel">
      <div id="view-tabs" role="tablist" aria-label="Usage time range" hidden></div>
      <section id="analytics-view"></section>
    </section>
  </main>
  <script type="module" src="${script}"></script>
</body>
</html>`;
}
