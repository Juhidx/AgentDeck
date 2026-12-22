import * as vscode from 'vscode';
import { buildProviderInsights } from '../shared/analytics-insights';
import { AccountIndexStore } from '../runtime/accounts/index-store';
import type { AdviceSamples } from '../runtime/analytics/advice-samples';
import { ClaudeSessionSource } from '../runtime/analytics/claude-session-source';
import { AdviceFeedbackStore, AdviceOrchestrator, type ByokSecretProvider } from '../runtime/analytics/advice';
import { UsageAnalyticsCoordinator } from '../runtime/analytics/coordinator';
import { HistoryClear } from '../runtime/analytics/history-clear';
import { SvgArtifactExporter } from '../runtime/analytics/exporter';
import { createImportedUsageOverlay } from '../runtime/analytics/imported-overlay';
import { UsageInsightEngine } from '../runtime/analytics/insights';
import { indexedAnalyticsProviders } from '../runtime/analytics/maintenance';
import { MilestoneEvaluator } from '../runtime/analytics/milestones';
import { AnalyticsArchiveStore } from '../runtime/analytics/portable-archive';
import { AccountOwnershipResolver } from '../runtime/analytics/project-identity';
import { AnalyticsQuotaEvidence } from '../runtime/analytics/quota-evidence';
import { createUsageAnalyticsRegistry } from '../runtime/analytics/registry';
import { AnalyticsStateStore } from '../runtime/analytics/state';
import { agentDeckHome } from '../runtime/paths';
import type { AccountSummary, MultiAccountProvider } from '../shared/accounts';
import type { AnalyticsCapabilities, AnalyticsPreferencesPatch, IndexedAnalyticsProvider, ProviderAnalyticsSnapshot } from '../shared/analytics';
import { defaultAnalyticsPreferences } from '../shared/analytics-preferences';
import { isImplementedAnalyticsTab, type ClaudeResumeTarget, type ImplementedAnalyticsTab } from '../shared/analytics-rpc';
import { DEFAULT_PROVIDER_ORDER, type Provider } from '../shared/providers';
import { parseAnalyticsOpenTarget, parseAnalyticsWebviewMessage,
  type AnalyticsExtensionToWebview, type AnalyticsOpenTarget, type AnalyticsWebviewToExtension } from '../shared/rpc';
import { AnalyticsEvidenceLoader, type AnalyticsEvidenceSession } from './analytics-evidence-loader';
import { analyticsHtml } from './analytics-html';
import { AnalyticsMaintenanceController, type AnalyticsMutationEvent } from './analytics-maintenance';
import {
  AnalyticsAdviceController,
  AnalyticsExportArchiveController,
  type AnalyticsPanelActionHost,
  type AnalyticsSessionContext,
} from './analytics-panel-actions';
import {
  AnalyticsRefreshController,
  type AnalyticsReader,
  type AnalyticsRefreshSession,
} from './analytics-refresh-controller';
import { ClaudeResume } from './claude-resume';
import { ConversationViewer } from './conversation-viewer';
import { GitHubHeatmapPublisher } from './github-publish';
import type { AnalyticsBackgroundIndexMode } from './settings';

export const analyticsViewType = 'agentDeck.usageAnalytics';
const title = 'AgentDeck: Usage Analytics';
const unknownCapabilities: AnalyticsCapabilities = {
  tokens: false, costs: false, sessions: false, projects: false, content: false, branches: false, quotaHistory: false,
};

type MaintenanceDependency = Pick<AnalyticsMaintenanceController, 'inventory' | 'refreshPricing' | 'rebuildIndex' | 'clearDerivedData'>;

export interface AnalyticsPanelDependencies {
  createReader?: () => AnalyticsReader;
  state?: Pick<AnalyticsStateStore, 'preferences' | 'updatePreferences'>;
  readAccounts?: (provider: MultiAccountProvider) => Promise<AccountSummary[]>;
  evidence?: Pick<AnalyticsQuotaEvidence, 'historyFor' | 'weeklyFor'>;
  sessionMetadata?: Pick<import('../runtime/analytics/session-metadata').SessionMetadataReader, 'read'>;
  snippets?: Pick<ClaudeSessionSource, 'turnSnippet'>;
  conversations?: Pick<ConversationViewer, 'open' | 'cancel' | 'dispose'>;
  resumes?: Pick<ClaudeResume, 'open' | 'cancel'>;
  maintenance?: MaintenanceDependency;
  backgroundIndexMode?: () => AnalyticsBackgroundIndexMode;
  onVisibilityChange?: (visible: boolean) => void;
  secrets?: ByokSecretProvider;
  advice?: AdviceOrchestrator;
  samples?: Pick<AdviceSamples, 'read'>;
  adviceFeedback?: AdviceFeedbackStore;
  insights?: UsageInsightEngine;
  exporter?: SvgArtifactExporter;
  milestones?: MilestoneEvaluator;
  githubPublisher?: GitHubHeatmapPublisher;
  archiveStore?: AnalyticsArchiveStore;
  ownership?: AccountOwnershipResolver;
  historyClear?: HistoryClear;
  workspaceRoots?: () => readonly string[];
}

interface PanelSession extends AnalyticsSessionContext, AnalyticsEvidenceSession, AnalyticsRefreshSession {
  panel: vscode.WebviewPanel;
  reader: AnalyticsReader;
  provider: Provider | 'compare';
  tab: ImplementedAnalyticsTab;
  accountId: string;
  preferredAccountId: string;
  accounts: Record<MultiAccountProvider, AccountSummary[]>;
  inventoryRead?: symbol;
  preferencesLoaded?: boolean;
  preferences: ReturnType<typeof defaultAnalyticsPreferences>;
  disposables: vscode.Disposable[];
  visible: boolean;
  ready: boolean;
  revision: number;
  pricingRevision: number;
}

export class AnalyticsPanel implements vscode.WebviewPanelSerializer, vscode.Disposable {
  private session: PanelSession | undefined;
  private readonly snippets: Pick<ClaudeSessionSource, 'turnSnippet'>;
  private readonly metadata: AnalyticsPanelDependencies['sessionMetadata'];
  private metadataRead?: AbortController;
  private snippetRead: AbortController | undefined;
  private preferenceWrites = Promise.resolve();
  private readonly createReader: () => AnalyticsReader;
  private readonly state: Pick<AnalyticsStateStore, 'preferences' | 'updatePreferences'>;
  private readonly conversations: Pick<ConversationViewer, 'open' | 'cancel' | 'dispose'>;
  private readonly resumes: Pick<ClaudeResume, 'open' | 'cancel'>;
  private readonly historyClear: HistoryClear;
  private readonly maintenance: MaintenanceDependency;
  private readonly ownedMaintenance?: AnalyticsMaintenanceController;
  private readonly onVisibilityChange: (visible: boolean) => void;
  private readonly evidenceLoader: AnalyticsEvidenceLoader<PanelSession>;
  private readonly refreshController: AnalyticsRefreshController<PanelSession>;
  private readonly adviceController: AnalyticsAdviceController<PanelSession>;
  private readonly exportArchive: AnalyticsExportArchiveController<PanelSession>;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly enabled: () => boolean,
    deps: AnalyticsPanelDependencies = {},
  ) {
    this.metadata = deps.sessionMetadata;
    this.snippets = deps.snippets ?? new ClaudeSessionSource();
    const resolvedSecrets = deps.secrets ?? emptySecretProvider;
    const resolvedAdvice = deps.advice ?? new AdviceOrchestrator(resolvedSecrets);
    const resolvedFeedback = deps.adviceFeedback ?? new AdviceFeedbackStore();
    const resolvedInsights = deps.insights ?? new UsageInsightEngine();
    const resolvedExporter = deps.exporter ?? new SvgArtifactExporter();
    const resolvedMilestones = deps.milestones ?? new MilestoneEvaluator();
    const resolvedGitHub = deps.githubPublisher ?? new GitHubHeatmapPublisher();
    const resolvedArchive = deps.archiveStore ?? new AnalyticsArchiveStore();
    const resolvedOwnership = deps.ownership ?? new AccountOwnershipResolver();

    this.historyClear = deps.historyClear ?? new HistoryClear();
    this.state = deps.state ?? new AnalyticsStateStore();
    this.createReader = deps.createReader ?? (() => new UsageAnalyticsCoordinator(
      createUsageAnalyticsRegistry(),
      undefined,
      createImportedUsageOverlay(resolvedArchive, resolvedOwnership, this.state),
    ));
    const readAccounts = deps.readAccounts ?? (async provider => (await new AccountIndexStore(agentDeckHome(), provider).list()).accounts);
    const evidence = deps.evidence ?? new AnalyticsQuotaEvidence();
    this.conversations = deps.conversations ?? new ConversationViewer();
    this.resumes = deps.resumes ?? new ClaudeResume();
    const backgroundIndexMode = deps.backgroundIndexMode ?? (() => 'whenExplorerOpen');
    this.onVisibilityChange = deps.onVisibilityChange ?? (() => undefined);

    if (deps.maintenance) {
      this.maintenance = deps.maintenance;
    } else {
      this.ownedMaintenance = new AnalyticsMaintenanceController(
        enabled, undefined, undefined, undefined, event => this.handleMutation(event), undefined, resolvedSecrets);
      this.maintenance = this.ownedMaintenance;
    }

    this.evidenceLoader = new AnalyticsEvidenceLoader(
      {
        onAccountChanged: () => {
          this.snippetRead?.abort();
          this.adviceController.invalidateConsent();
        },
        isVisible: session => this.isVisible(session),
        post: (session, message) => this.post(session, message),
      },
      readAccounts,
      evidence,
    );

    this.refreshController = new AnalyticsRefreshController(
      {
        isVisible: session => this.isVisible(session),
        post: (session, message) => this.post(session, message),
        sendSnapshot: (session, snapshot) => this.sendSnapshot(session, snapshot),
        onSnapshotRefreshed: session => this.evidenceLoader.loadQuotaHistory(session),
        onCachedSnapshotPresent: session => this.evidenceLoader.loadWeeklyValue(session),
        onCompareUpdated: session => this.exportArchive.loadCrossProjects(session),
        onPreferencesUpdated: session => {
          if (session.tab === 'milestones' && session.preferences.enableAchievements) {
            void this.exportArchive.syncMilestones(session);
          }
        },
      },
      this.createReader,
      this.state,
      backgroundIndexMode,
    );

    const host: AnalyticsPanelActionHost<PanelSession> = {
      isEnabled: () => this.enabled(),
      currentSession: () => this.session,
      isVisible: session => this.isVisible(session),
      post: (session, message) => this.post(session, message),
      snapshot: (session, provider) => session.reader.snapshot(provider),
      collectLoadedSnapshots: session => this.refreshController.collectSnapshots(session, 'merged'),
      collectSnapshotsWithHydration: session => this.refreshController.collectSnapshotsWithHydration(session, 'merged'),
      collectLiveSnapshots: session => this.refreshController.collectSnapshots(session, 'live'),
      collectLiveSnapshotsWithHydration: session => this.refreshController.collectSnapshotsWithHydration(session, 'live'),
      onImportedChanged: session => {
        if (session) this.refreshController.refreshImportedOverlay(session);
      },
      showExportTab: session => this.showExportTab(session),
      loadInventory: session => this.loadInventory(session),
    };
    this.adviceController = new AnalyticsAdviceController(host, resolvedSecrets, resolvedAdvice, resolvedFeedback, resolvedInsights, deps.samples);
    this.exportArchive = new AnalyticsExportArchiveController(
      host, resolvedExporter, resolvedMilestones, resolvedGitHub, resolvedArchive, resolvedOwnership, deps.workspaceRoots,
    );
  }

  reconfigureBackgroundIndex(): void {
    this.refreshController.reconfigureBackgroundIndex(this.session);
  }

  handleMutation(event: AnalyticsMutationEvent): void {
    const session = this.session;
    if (!session) return;
    if (event.resetUi) {
      // Recreate the webview to drop all form drafts and sharing targets, even when no preferences file existed.
      const panel = session.panel;
      this.release(session);
      panel.webview.html = '';
      this.attach(panel, { provider: 'codex', tab: 'settings' });
      return;
    }
    const affected = new Set<Provider | 'compare'>(event.providers ?? []);
    if (event.providers?.length) affected.add('compare');
    if (event.cancelOnly) {
      if (affected.has(session.provider)) this.refreshController.stopRefresh(session);
      for (const provider of event.providers ?? []) session.reader.cancel(provider);
      return;
    }
    if (affected.has(session.provider)) this.refreshController.stopRefresh(session);
    for (const provider of event.providers ?? []) session.reader.invalidate(provider);
    if (event.providers?.length) session.pricingRevision++;
    if (event.adviceChanged) {
      this.adviceController.invalidateConsent();
      if (session.tab === 'insights') this.adviceController.loadState(session);
    }
    if (event.importedChanged) {
      this.refreshController.refreshImportedOverlay(session);
      if (session.provider === 'compare') this.exportArchive.loadCrossProjects(session);
    }
    if (event.preferencesChanged) {
      void this.state.preferences().then(preferences => {
        if (this.session !== session) return;
        session.preferences = preferences;
        session.preferencesLoaded = true;
        this.post(session, { type: 'analytics:preferences', preferences });
        if (session.tab === 'settings') this.loadInventory(session);
        if (session.tab === 'milestones' && preferences.enableAchievements) void this.exportArchive.syncMilestones(session);
        if (affected.has(session.provider) && this.isVisible(session)) this.refreshController.startRefresh(session, 'projection');
      }, () => undefined);
      return;
    }
    if (session.tab === 'settings') this.loadInventory(session);
    if (session.tab === 'milestones' && session.preferences.enableAchievements) void this.exportArchive.syncMilestones(session);
    if (affected.has(session.provider) && this.isVisible(session)) this.refreshController.startRefresh(session, 'projection');
  }

  open(input?: unknown): void {
    if (!this.enabled()) return;
    const target = parseAnalyticsOpenTarget(input ?? {});
    if (!target) return;
    if (this.session) {
      if (target.provider) {
        this.selectProvider(this.session, target.provider, target.accountId);
      } else if (isImplementedAnalyticsTab(target.tab) && this.session.provider === 'compare') {
        const targetProvider = DEFAULT_PROVIDER_ORDER.find(id => this.session?.reader.snapshot(id)) ?? 'codex';
        this.selectProvider(this.session, targetProvider);
      }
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

  refreshSessionMetadata(): void {
    this.metadataRead?.abort();
    const session = this.session;
    if (!session || !this.metadata || session.provider === 'compare' || session.tab !== 'sessions' ||
        !session.ready || !this.isVisible(session)) return;
    const provider = session.provider;
    this.post(session, { type: 'analytics:sessionMetadata', provider, entries: {} });
    const snapshot = session.reader.snapshot(provider);
    if (!snapshot?.sessionRows?.length) return;
    const read = new AbortController();
    this.metadataRead = read;
    void this.metadata.read(snapshot, read.signal).then(entries => {
      if (!read.signal.aborted && this.isVisible(session) && session.provider === provider && session.tab === 'sessions') {
        this.post(session, { type: 'analytics:sessionMetadata', provider, entries });
      }
    }, () => undefined);
  }

  refreshAccountStrip(): void {
    if (this.session) this.evidenceLoader.loadAccounts(this.session);
  }

  close(): void {
    this.cancelSessionActions();
    const session = this.session;
    if (!session) return;
    this.release(session);
    session.panel.dispose();
  }

  dispose(): void {
    this.close();
    this.conversations.dispose();
    this.ownedMaintenance?.dispose();
  }

  exportPortableBackup(scope: 'overall' | 'project' = 'overall', projectKey?: string): Promise<void> {
    return this.exportArchive.exportPortableBackup(scope, projectKey);
  }

  importPortableBackup(): Promise<void> {
    return this.exportArchive.importPortableBackup();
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
            this.evidenceLoader.loadAccounts(session);
            if (session.tab === 'settings') this.loadInventory(session);
            this.refreshController.startRefresh(session);
          }
        } else {
          this.cancelSessionActions();
          this.adviceController.invalidateConsent();
          this.exportArchive.clearPendingSeals();
          this.evidenceLoader.clearPendingReads(session);
          delete session.inventoryRead;
          this.refreshController.stopRefresh(session);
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
    this.adviceController.invalidateConsent();
    this.exportArchive.clearPendingSeals();
    this.refreshController.stopRefresh(session);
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
      this.refreshSessionMetadata();
      this.evidenceLoader.loadAccounts(session);
      if (session.tab === 'settings') this.loadInventory(session);
      if (session.tab === 'insights') this.adviceController.loadState(session);
      if (session.tab === 'milestones' && session.preferences.enableAchievements) {
        void this.exportArchive.syncMilestones(session);
      }
      this.refreshController.startRefresh(session);
      return;
    }
    if (!session.ready) return;
    if (this.handleNavigationMessage(session, request)) return;
    if (this.handleSessionAndSettingsMessage(session, request)) return;
    if (this.handleAdviceMessage(session, request)) return;
    this.handleExportMessage(session, request);
  }

  private handleNavigationMessage(session: PanelSession, request: AnalyticsWebviewToExtension): boolean {
    switch (request.type) {
      case 'analytics:selectProvider':
        this.selectProvider(session, request.provider);
        return true;
      case 'analytics:selectAccount':
        if (request.provider === session.provider) this.selectAccount(session, request.accountId);
        return true;
      case 'analytics:selectTab':
        if (isImplementedAnalyticsTab(request.tab)) this.selectTab(session, request.tab);
        return true;
      case 'analytics:refresh':
        if (!request.provider || request.provider === session.provider) {
          this.evidenceLoader.loadAccounts(session);
          this.refreshController.startRefresh(session, 'manual');
        }
        return true;
      case 'analytics:cancelIndexing':
        if (!request.provider || request.provider === session.provider) {
          this.refreshController.stopRefresh(session);
          this.post(session, { type: 'analytics:feedback', scope: 'indexing', level: 'info', message: 'Indexing paused.' });
        }
        return true;
      default:
        return false;
    }
  }

  private handleSessionAndSettingsMessage(session: PanelSession, request: AnalyticsWebviewToExtension): boolean {
    switch (request.type) {
      case 'analytics:showTurnSnippet':
        this.showTurnSnippet(session, request.sessionKey, request.turnKey);
        return true;
      case 'analytics:openConversation':
        if (request.provider === 'claude') this.openConversation(session, request.sessionKey);
        return true;
      case 'analytics:resumeSession':
        this.resumeSession(session, request.sessionKey, request.target);
        return true;
      case 'analytics:patchPreferences':
        if (canPatchPreferences(session, request.patch)) this.patchPreferences(session, request.patch);
        return true;
      case 'analytics:refreshPricing':
        if (session.tab === 'settings') this.refreshPricing(session);
        return true;
      case 'analytics:dataAction':
        if (request.action === 'clearQuotaHistory') {
          if (session.tab === 'settings' && request.provider === session.provider) void this.clearQuotaHistory(session);
          return true;
        }
        if (session.tab === 'settings' &&
            (request.action === 'rebuildIndex' || request.action === 'clearAdvice' || request.action === 'clearByokKey' ||
              request.action === 'clearImportedBackups' || request.action === 'resetUi' || request.action === 'clearAllDerived')) {
          this.runDataAction(session, request.action, request.provider);
        }
        return true;
      default:
        return false;
    }
  }

  private handleAdviceMessage(session: PanelSession, request: AnalyticsWebviewToExtension): boolean {
    switch (request.type) {
      case 'analytics:configureByokKey':
        if (session.tab === 'insights' || session.tab === 'settings') this.adviceController.configureByokKey(session);
        return true;
      case 'analytics:invalidateAdvice':
        this.adviceController.invalidateConsent();
        return true;
      case 'analytics:prepareAdvice':
        if (session.tab === 'insights' && request.provider === session.provider) {
          void this.adviceController.prepare(session, request.provider, request.mode, request.includePromptSamples);
        }
        return true;
      case 'analytics:sendAdvice':
        if (session.tab === 'insights') this.adviceController.send(session, request.sealId);
        return true;
      case 'analytics:feedbackAdvice':
        if (session.tab === 'insights') {
          this.adviceController.recordFeedback(session, request.adviceId, request.verdict, request.snoozeDays);
        }
        return true;
      default:
        return false;
    }
  }

  private handleExportMessage(session: PanelSession, request: AnalyticsWebviewToExtension): boolean {
    switch (request.type) {
      case 'analytics:previewExport':
        if (session.tab === 'export') void this.exportArchive.previewExport(session, request.options, request.requestId);
        return true;
      case 'analytics:saveBadge':
        void this.exportArchive.saveBadge(session, request.badgeId);
        return true;
      case 'analytics:saveExport':
        if (session.tab === 'export') this.exportArchive.saveExport(session, request.previewId);
        return true;
      case 'analytics:publishGitHub':
        if (session.tab === 'export') {
          this.exportArchive.publishGitHub(session, request.previewId, `${request.owner}/${request.repo}`, request.branch, request.path);
        }
        return true;
      case 'analytics:exportBackup':
        if (session.tab === 'export' || session.tab === 'settings' || session.provider === 'compare') {
          void this.exportArchive.exportPortableBackup(request.scope, request.projectKey).catch(() => undefined);
        }
        return true;
      case 'analytics:previewImportBackup':
        if (session.tab === 'export' || session.tab === 'settings') {
          void this.exportArchive.importPortableBackup().catch(() => undefined);
        }
        return true;
      case 'analytics:commitImportBackup':
        if (session.tab === 'export' || session.tab === 'settings') {
          this.exportArchive.commitImportBackup(session, request.importSealId, request.overlapPolicy);
        }
        return true;
      case 'analytics:cancelImport':
        this.exportArchive.cancelImport();
        return true;
      case 'analytics:listProjects':
        if (session.tab === 'settings' || session.tab === 'export') this.exportArchive.loadCrossProjects(session);
        return true;
      case 'analytics:setProjectLedger':
        if (session.tab === 'settings' || session.tab === 'export') {
          void this.exportArchive.syncProjectLedger(session, request.projectKey, request.enabled ? 'enable' : 'disable');
        }
        return true;
      case 'analytics:syncProjectLedger':
        if (session.provider === 'compare' || session.tab === 'settings' || session.tab === 'export') {
          void this.exportArchive.syncProjectLedger(session, request.projectKey, session.provider === 'compare' ? 'confirm' : 'sync').catch(() => undefined);
        }
        return true;
      default:
        return false;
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
    }, () => {
      if (permitted()) {
        this.post(session, { type: 'analytics:feedback', scope: 'conversation', level: 'warn',
          message: 'The Claude conversation could not be read.' });
      }
    });
  }

  private resumeSession(session: PanelSession, sessionKey: string, target: ClaudeResumeTarget): void {
    const permitted = () => this.canUseClaudeSession(session, sessionKey);
    if (!permitted()) return;
    void this.resumes.open(sessionKey, target, permitted).then(message => {
      if (message && permitted()) this.post(session, { type: 'analytics:feedback', scope: 'resume', level: 'warn', message });
    }, () => {
      if (permitted()) {
        this.post(session, { type: 'analytics:feedback', scope: 'resume', level: 'warn',
          message: 'The Claude session could not be resumed.' });
      }
    });
  }

  private canUseClaudeSession(session: PanelSession, sessionKey: string): boolean {
    return this.isVisible(session) && session.provider === 'claude' && session.tab === 'sessions' &&
      Boolean(session.reader.snapshot('claude')?.sessionRows?.some(row => row.sessionKey === sessionKey));
  }

  private showTurnSnippet(session: PanelSession, sessionKey: string, turnKey: string): void {
    const { revision, accountId } = session;
    const permitted = () => {
      if (!this.isVisible(session) || session.provider !== 'claude' || session.tab !== 'insights' ||
          session.revision !== revision || session.accountId !== accountId || !session.preferences.showCostliestTurns) return false;
      const snapshot = session.reader.snapshot('claude');
      if (!snapshot) return false;
      const report = buildProviderInsights(snapshot, { preferences: session.preferences,
        timeZone: session.preferences.timeZone, period: '30d' });
      return report.claudeCostliestTurns?.some(row => row.sessionKey === sessionKey && row.turnKey === turnKey);
    };
    if (!permitted()) return;
    this.snippetRead?.abort();
    const read = new AbortController();
    this.snippetRead = read;
    void this.snippets.turnSnippet(sessionKey, turnKey, read.signal).catch(() => undefined).then(snippet => {
      if (read.signal.aborted || !permitted()) return;
      void vscode.window.showInformationMessage('Local Claude prompt excerpt', { modal: true,
        detail: snippet ?? 'The prompt is unavailable in the recent transcript window.' });
    });
  }

  private cancelSessionActions(): void {
    this.metadataRead?.abort();
    this.snippetRead?.abort();
    this.conversations.cancel();
    this.resumes.cancel();
  }

  private patchPreferences(session: PanelSession, patch: AnalyticsPreferencesPatch): void {
    if (patch.advice) this.adviceController.invalidateConsent();
    this.preferenceWrites = this.preferenceWrites.then(async () => {
      const preferences = await this.state.updatePreferences(patch);
      if (this.session !== session) return;
      const reproject = affectedProvidersForPatch(patch);
      const reprojectActive = session.provider === 'compare'
        ? reproject.length > 0
        : reproject.includes(session.provider as IndexedAnalyticsProvider);
      if (reprojectActive) this.refreshController.stopRefresh(session);
      for (const provider of reproject) session.reader.invalidate(provider);
      if (patch.customModelPricingJson !== undefined || patch.claudePricingBackend !== undefined) session.pricingRevision++;
      if (patch.advice) this.adviceController.invalidateConsent();
      if (!preferences.showCostliestTurns) this.snippetRead?.abort();
      session.preferences = preferences;
      session.preferencesLoaded = true;
      if (patch.enableAchievements) {
        void this.exportArchive.syncMilestones(session);
      }
      if (!preferences.autoRefreshExplorer) this.refreshController.clearTimer(session);
      this.post(session, { type: 'analytics:preferences', preferences });
      const needsContentBackfill = (patch.enableContentAnalysis === true || patch.showCostliestTurns === true) && session.provider === 'claude';
      if (reprojectActive) this.refreshController.startRefresh(session, needsContentBackfill ? 'manual' : 'projection');
      else if (patch.showWeeklyEquivalentValue !== undefined) this.evidenceLoader.loadWeeklyValue(session);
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
    }, () => {
      if (!this.isVisible(session)) return;
      this.post(session, { type: 'analytics:feedback', scope: 'pricing', level: 'warn',
        message: 'Could not refresh the LiteLLM pricing catalog. Existing local rates remain active.' });
    });
  }

  private async clearQuotaHistory(session: PanelSession): Promise<void> {
    const { provider, accountId } = session;
    if (provider === 'compare' || session.preferredAccountId !== accountId) return;
    const current = () => this.isVisible(session) && session.tab === 'settings' && session.provider === provider &&
      session.accountId === accountId && this.evidenceLoader.hasAccount(session, accountId);
    const feedback = (message: string, level: 'info' | 'warn' = 'info') =>
      this.post(session, { type: 'analytics:feedback', scope: 'maintenance', level, message });
    try {
      const account = Object.values(session.accounts).flat().find(row => row.provider === provider && row.accountId === accountId);
      if (accountId !== 'all' && !account) return;
      const choices = await this.historyClear.choices({ provider, accountId, ...(account && { accountLabel: account.label }) });
      if (!current()) return;
      if (!choices.length) return feedback('No matching quota history is stored.');
      const choice = await vscode.window.showQuickPick(choices, { title: 'Choose one quota history to clear' });
      if (!choice || !current()) return;
      const confirm = 'Clear quota history';
      const answer = await vscode.window.showWarningMessage(`Clear ${choice.label}? This removes recorded observations. Reset schedules and saved accounts are preserved.`,
        { modal: true }, confirm);
      if (answer !== confirm || !current()) return;
      if (!await choice.clear(current)) return feedback('History or selection changed. Review the current history and try again.', 'warn');
      if (this.session !== session) return;
      this.evidenceLoader.clearPendingReads(session);
      this.evidenceLoader.loadAccounts(session);
      if (provider === 'copilot') {
        this.refreshController.stopRefresh(session);
        session.reader.invalidate(provider);
        this.refreshController.startRefresh(session, 'manual');
      }
      feedback('Cleared the selected quota history.');
    } catch {
      feedback('Could not clear the selected quota history. Refresh and try again.', 'warn');
    }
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
      if (action === 'clearAdvice' || action === 'clearByokKey' || action === 'clearAllDerived') {
        this.adviceController.invalidateConsent();
        if (session.tab === 'insights') this.adviceController.loadState(session);
      }
      if ((action === 'clearImportedBackups' || action === 'clearAllDerived') && session.provider === 'compare') {
        this.exportArchive.loadCrossProjects(session);
      }
    }, () => {
      if (!this.isVisible(session)) return;
      this.post(session, { type: 'analytics:feedback', scope: 'maintenance', level: 'warn',
        message: 'The analytics maintenance action could not be completed.' });
    });
  }

  private showExportTab(session: PanelSession): void {
    if (session.provider === 'compare') {
      const targetProvider = DEFAULT_PROVIDER_ORDER.find(id => session.reader.snapshot(id)) ?? 'codex';
      this.selectProvider(session, targetProvider);
    }
    if (session.tab !== 'export') {
      this.selectTab(session, 'export');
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
    this.adviceController.invalidateConsent();
    this.snippetRead?.abort();
    if (changed) {
      this.cancelSessionActions();
      this.refreshController.stopRefresh(session);
    }
    session.provider = provider;
    session.preferredAccountId = provider === 'compare' ? 'all' : (accountId ?? 'all');
    session.accountId = provider === 'compare'
      ? 'all'
      : (this.evidenceLoader.hasAccount(session, session.preferredAccountId) ? session.preferredAccountId : 'all');
    this.post(session, { type: 'analytics:navigate', provider, accountId: session.accountId });
    if (provider === 'compare') {
      this.post(session, { type: 'analytics:compare', compare: { providers: this.refreshController.collectSnapshots(session, 'merged') } });
      this.exportArchive.loadCrossProjects(session);
      this.refreshController.startRefresh(session);
      return;
    }
    const cached = session.reader.snapshot(provider);
    if (cached) this.sendSnapshot(session, cached);
    this.evidenceLoader.loadAccounts(session);
    if (changed) this.refreshController.startRefresh(session);
  }

  private selectAccount(session: PanelSession, accountId: string): void {
    if (session.provider === 'compare' || !this.evidenceLoader.hasAccount(session, accountId)) return;
    this.adviceController.invalidateConsent();
    this.snippetRead?.abort();
    session.preferredAccountId = accountId;
    session.accountId = accountId;
    this.post(session, { type: 'analytics:navigate', provider: session.provider, accountId });
    this.evidenceLoader.loadQuotaHistory(session);
    this.evidenceLoader.loadWeeklyValue(session);
  }

  private selectTab(session: PanelSession, tab: ImplementedAnalyticsTab): void {
    if (tab !== 'insights') this.adviceController.invalidateConsent();
    if (session.tab !== tab) this.cancelSessionActions();
    session.tab = tab;
    this.post(session, { type: 'analytics:navigate', tab });
    if (tab === 'sessions') this.refreshSessionMetadata();
    if (tab === 'settings') this.loadInventory(session);
    if (tab === 'insights') this.adviceController.loadState(session);
    if (tab === 'milestones' && session.preferences.enableAchievements) void this.exportArchive.syncMilestones(session);
    this.evidenceLoader.loadWeeklyValue(session);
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
    if (session.provider === 'compare') this.exportArchive.loadCrossProjects(session);
  }

  private sendSnapshot(session: PanelSession, snapshot: ProviderAnalyticsSnapshot): void {
    this.post(session, { type: 'analytics:snapshot', provider: snapshot.provider, accountId: session.accountId,
      snapshot, dataRevision: ++session.revision });
    if (session.tab === 'sessions') this.refreshSessionMetadata();
    this.evidenceLoader.loadWeeklyValue(session);
    if (session.tab === 'milestones' && session.preferences.enableAchievements) {
      void this.exportArchive.syncMilestones(session);
    }
  }

  private post(session: PanelSession, message: AnalyticsExtensionToWebview): void {
    if (session.ready && this.isVisible(session)) {
      void Promise.resolve(session.panel.webview.postMessage(message)).catch(() => undefined);
      if (session.provider === 'compare' && (message.type === 'analytics:compare' || message.type === 'analytics:init' ||
          message.type === 'analytics:preferences')) this.evidenceLoader.loadComparison(session);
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
  if (patch.showCostliestTurns !== undefined || patch.claudePricingBackend !== undefined || patch.enableContentAnalysis !== undefined ||
      patch.calibrateContentFigures !== undefined) return ['claude'];
  return [];
}
