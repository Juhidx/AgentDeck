import * as vscode from 'vscode';
import { AccountIndexStore } from '../runtime/accounts/index-store';
import { AdviceFeedbackStore, AdviceOrchestrator, type ByokSecretProvider } from '../runtime/analytics/advice';
import { UsageAnalyticsCoordinator } from '../runtime/analytics/coordinator';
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
import { multiAccountProviders, type AccountSummary, type MultiAccountProvider } from '../shared/accounts';
import type { AnalyticsCapabilities, AnalyticsPreferencesPatch, IndexedAnalyticsProvider, ProviderAnalyticsSnapshot } from '../shared/analytics';
import { defaultAnalyticsPreferences } from '../shared/analytics-preferences';
import { isImplementedAnalyticsTab, type ClaudeResumeTarget, type ImplementedAnalyticsTab } from '../shared/analytics-rpc';
import { DEFAULT_PROVIDER_ORDER, type Provider } from '../shared/providers';
import { parseAnalyticsOpenTarget, parseAnalyticsWebviewMessage,
  type AnalyticsExtensionToWebview, type AnalyticsOpenTarget } from '../shared/rpc';
import { AnalyticsMaintenanceController, type AnalyticsMutationEvent } from './analytics-maintenance';
import {
  AnalyticsAdviceController,
  AnalyticsExportArchiveController,
  type AnalyticsPanelActionHost,
  type AnalyticsSessionContext,
} from './analytics-panel-actions';
import { ClaudeResume } from './claude-resume';
import { ConversationViewer } from './conversation-viewer';
import { GitHubHeatmapPublisher } from './github-publish';
import type { AnalyticsBackgroundIndexMode } from './settings';

export const analyticsViewType = 'agentDeck.usageAnalytics';
const title = 'AgentDeck: Usage Analytics';
const refreshIntervalMs = 60_000;
const unknownCapabilities: AnalyticsCapabilities = {
  tokens: false, costs: false, sessions: false, projects: false, content: false, branches: false, quotaHistory: false,
};

type AnalyticsReader = Pick<UsageAnalyticsCoordinator, 'hydrate' | 'snapshot' | 'refresh' | 'invalidate' | 'cancel' | 'dispose'> &
  Partial<Pick<UsageAnalyticsCoordinator, 'liveSnapshot' | 'reapplyImportedOverlay'>>;
type RefreshReason = 'automatic' | 'manual' | 'projection';
type MaintenanceDependency = Pick<AnalyticsMaintenanceController, 'inventory' | 'refreshPricing' | 'rebuildIndex' | 'clearDerivedData'>;

export interface AnalyticsPanelDependencies {
  createReader?: () => AnalyticsReader;
  state?: Pick<AnalyticsStateStore, 'preferences' | 'updatePreferences'>;
  readAccounts?: (provider: MultiAccountProvider) => Promise<AccountSummary[]>;
  evidence?: Pick<AnalyticsQuotaEvidence, 'historyFor' | 'weeklyFor'>;
  conversations?: Pick<ConversationViewer, 'open' | 'cancel' | 'dispose'>;
  resumes?: Pick<ClaudeResume, 'open' | 'cancel'>;
  maintenance?: MaintenanceDependency;
  backgroundIndexMode?: () => AnalyticsBackgroundIndexMode;
  onVisibilityChange?: (visible: boolean) => void;
  secrets?: ByokSecretProvider;
  advice?: AdviceOrchestrator;
  adviceFeedback?: AdviceFeedbackStore;
  insights?: UsageInsightEngine;
  exporter?: SvgArtifactExporter;
  milestones?: MilestoneEvaluator;
  githubPublisher?: GitHubHeatmapPublisher;
  archiveStore?: AnalyticsArchiveStore;
  ownership?: AccountOwnershipResolver;
  workspaceRoots?: () => readonly string[];
}

interface PanelSession extends AnalyticsSessionContext {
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
  private readonly createReader: () => AnalyticsReader;
  private readonly state: Pick<AnalyticsStateStore, 'preferences' | 'updatePreferences'>;
  private readonly readAccounts: (provider: MultiAccountProvider) => Promise<AccountSummary[]>;
  private readonly evidence: Pick<AnalyticsQuotaEvidence, 'historyFor' | 'weeklyFor'>;
  private readonly conversations: Pick<ConversationViewer, 'open' | 'cancel' | 'dispose'>;
  private readonly resumes: Pick<ClaudeResume, 'open' | 'cancel'>;
  private readonly maintenance: MaintenanceDependency;
  private readonly ownedMaintenance?: AnalyticsMaintenanceController;
  private readonly backgroundIndexMode: () => AnalyticsBackgroundIndexMode;
  private readonly onVisibilityChange: (visible: boolean) => void;
  private readonly adviceController: AnalyticsAdviceController;
  private readonly exportArchive: AnalyticsExportArchiveController;

  constructor(extensionUri: vscode.Uri, enabled: () => boolean, dependencies?: AnalyticsPanelDependencies);
  constructor(
    extensionUri: vscode.Uri,
    enabled: () => boolean,
    createReader?: () => AnalyticsReader,
    state?: Pick<AnalyticsStateStore, 'preferences' | 'updatePreferences'>,
    readAccounts?: (provider: MultiAccountProvider) => Promise<AccountSummary[]>,
    evidence?: Pick<AnalyticsQuotaEvidence, 'historyFor' | 'weeklyFor'>,
    conversations?: Pick<ConversationViewer, 'open' | 'cancel' | 'dispose'>,
    resumes?: Pick<ClaudeResume, 'open' | 'cancel'>,
    maintenance?: MaintenanceDependency,
    backgroundIndexMode?: () => AnalyticsBackgroundIndexMode,
    onVisibilityChange?: (visible: boolean) => void,
    secrets?: ByokSecretProvider,
    advice?: AdviceOrchestrator,
    adviceFeedback?: AdviceFeedbackStore,
    insights?: UsageInsightEngine,
    exporter?: SvgArtifactExporter,
    milestones?: MilestoneEvaluator,
    githubPublisher?: GitHubHeatmapPublisher,
  );
  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly enabled: () => boolean,
    optionsOrCreateReader?: AnalyticsPanelDependencies | (() => AnalyticsReader),
    state?: Pick<AnalyticsStateStore, 'preferences' | 'updatePreferences'>,
    readAccounts?: (provider: MultiAccountProvider) => Promise<AccountSummary[]>,
    evidence?: Pick<AnalyticsQuotaEvidence, 'historyFor' | 'weeklyFor'>,
    conversations?: Pick<ConversationViewer, 'open' | 'cancel' | 'dispose'>,
    resumes?: Pick<ClaudeResume, 'open' | 'cancel'>,
    maintenance?: MaintenanceDependency,
    backgroundIndexMode?: () => AnalyticsBackgroundIndexMode,
    onVisibilityChange?: (visible: boolean) => void,
    secrets?: ByokSecretProvider,
    advice?: AdviceOrchestrator,
    adviceFeedback?: AdviceFeedbackStore,
    insights?: UsageInsightEngine,
    exporter?: SvgArtifactExporter,
    milestones?: MilestoneEvaluator,
    githubPublisher?: GitHubHeatmapPublisher,
  ) {
    const deps: AnalyticsPanelDependencies = typeof optionsOrCreateReader === 'object' && optionsOrCreateReader !== null
      ? optionsOrCreateReader
      : {
        ...(optionsOrCreateReader && { createReader: optionsOrCreateReader }),
        ...(state && { state }),
        ...(readAccounts && { readAccounts }),
        ...(evidence && { evidence }),
        ...(conversations && { conversations }),
        ...(resumes && { resumes }),
        ...(maintenance && { maintenance }),
        ...(backgroundIndexMode && { backgroundIndexMode }),
        ...(onVisibilityChange && { onVisibilityChange }),
        ...(secrets && { secrets }),
        ...(advice && { advice }),
        ...(adviceFeedback && { adviceFeedback }),
        ...(insights && { insights }),
        ...(exporter && { exporter }),
        ...(milestones && { milestones }),
        ...(githubPublisher && { githubPublisher }),
      };

    const resolvedSecrets = deps.secrets ?? emptySecretProvider;
    const resolvedAdvice = deps.advice ?? new AdviceOrchestrator(resolvedSecrets);
    const resolvedFeedback = deps.adviceFeedback ?? new AdviceFeedbackStore();
    const resolvedInsights = deps.insights ?? new UsageInsightEngine();
    const resolvedExporter = deps.exporter ?? new SvgArtifactExporter();
    const resolvedMilestones = deps.milestones ?? new MilestoneEvaluator();
    const resolvedGitHub = deps.githubPublisher ?? new GitHubHeatmapPublisher();
    const resolvedArchive = deps.archiveStore ?? new AnalyticsArchiveStore();
    const resolvedOwnership = deps.ownership ?? new AccountOwnershipResolver();

    this.createReader = deps.createReader ?? (() => new UsageAnalyticsCoordinator(
      createUsageAnalyticsRegistry(),
      undefined,
      createImportedUsageOverlay(resolvedArchive, resolvedOwnership),
    ));
    this.state = deps.state ?? new AnalyticsStateStore();
    this.readAccounts = deps.readAccounts ?? (async provider => (await new AccountIndexStore(agentDeckHome(), provider).list()).accounts);
    this.evidence = deps.evidence ?? new AnalyticsQuotaEvidence();
    this.conversations = deps.conversations ?? new ConversationViewer();
    this.resumes = deps.resumes ?? new ClaudeResume();
    this.backgroundIndexMode = deps.backgroundIndexMode ?? (() => 'whenExplorerOpen');
    this.onVisibilityChange = deps.onVisibilityChange ?? (() => undefined);

    if (deps.maintenance) {
      this.maintenance = deps.maintenance;
    } else {
      this.ownedMaintenance = new AnalyticsMaintenanceController(
        enabled, undefined, undefined, undefined, event => this.handleMutation(event), undefined, resolvedSecrets);
      this.maintenance = this.ownedMaintenance;
    }

    const host: AnalyticsPanelActionHost = {
      isEnabled: () => this.enabled(),
      currentSession: () => this.session,
      isVisible: session => this.isVisible(session as PanelSession),
      post: (session, message) => this.post(session as PanelSession, message),
      snapshot: (session, provider) => (session as PanelSession).reader.snapshot(provider),
      collectLoadedSnapshots: session => this.collectLoadedSnapshots(session as PanelSession),
      collectSnapshotsWithHydration: session => this.collectSnapshotsWithHydration(session as PanelSession | undefined),
      collectLiveSnapshots: session => this.collectLiveSnapshots(session as PanelSession),
      collectLiveSnapshotsWithHydration: session => this.collectLiveSnapshotsWithHydration(session as PanelSession | undefined),
      onImportedChanged: session => {
        if (session) this.refreshImportedOverlay(session as PanelSession);
      },
      showExportTab: session => this.showExportTab(session as PanelSession),
      loadInventory: session => this.loadInventory(session as PanelSession),
    };
    this.adviceController = new AnalyticsAdviceController(host, resolvedSecrets, resolvedAdvice, resolvedFeedback, resolvedInsights);
    this.exportArchive = new AnalyticsExportArchiveController(
      host, resolvedExporter, resolvedMilestones, resolvedGitHub, resolvedArchive, resolvedOwnership, deps.workspaceRoots,
    );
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
    if (event.adviceChanged) {
      this.adviceController.invalidateConsent();
      if (session.tab === 'insights') this.adviceController.loadState(session);
    }
    if (event.importedChanged) {
      this.refreshImportedOverlay(session);
      if (session.provider === 'compare') this.exportArchive.loadCrossProjects(session);
    }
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
            this.loadAccounts(session);
            if (session.tab === 'settings') this.loadInventory(session);
            this.startRefresh(session);
          }
        } else {
          this.cancelSessionActions();
          this.exportArchive.clearPendingSeals();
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
    this.exportArchive.clearPendingSeals();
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
      if (session.tab === 'insights') this.adviceController.loadState(session);
      this.startRefresh(session);
      return;
    }
    if (!session.ready) return;
    switch (request.type) {
      case 'analytics:selectProvider':
        this.selectProvider(session, request.provider);
        break;
      case 'analytics:selectAccount':
        if (request.provider === session.provider) this.selectAccount(session, request.accountId);
        break;
      case 'analytics:selectTab':
        if (isImplementedAnalyticsTab(request.tab)) this.selectTab(session, request.tab);
        break;
      case 'analytics:openConversation':
        if (request.provider === 'claude') this.openConversation(session, request.sessionKey);
        break;
      case 'analytics:resumeSession':
        this.resumeSession(session, request.sessionKey, request.target);
        break;
      case 'analytics:patchPreferences':
        if (canPatchPreferences(session, request.patch)) this.patchPreferences(session, request.patch);
        break;
      case 'analytics:refreshPricing':
        if (session.tab === 'settings') this.refreshPricing(session);
        break;
      case 'analytics:configureByokKey':
        if (session.tab === 'insights' || session.tab === 'settings') this.adviceController.configureByokKey(session);
        break;
      case 'analytics:prepareAdvice':
        if (session.tab === 'insights' && request.provider === session.provider) {
          this.adviceController.prepare(session, request.provider, request.mode, request.includePromptSamples);
        }
        break;
      case 'analytics:sendAdvice':
        if (session.tab === 'insights') this.adviceController.send(session, request.sealId);
        break;
      case 'analytics:feedbackAdvice':
        if (session.tab === 'insights') {
          this.adviceController.recordFeedback(session, request.adviceId, request.verdict, request.snoozeDays);
        }
        break;
      case 'analytics:previewExport':
        if (session.tab === 'export') this.exportArchive.previewExport(session, request.options);
        break;
      case 'analytics:saveExport':
        if (session.tab === 'export') this.exportArchive.saveExport(session, request.previewId);
        break;
      case 'analytics:publishGitHub':
        if (session.tab === 'export') {
          this.exportArchive.publishGitHub(session, request.previewId, `${request.owner}/${request.repo}`, request.branch, request.path);
        }
        break;
      case 'analytics:exportBackup':
        if (session.tab === 'export' || session.tab === 'settings' || session.provider === 'compare') {
          void this.exportArchive.exportPortableBackup(request.scope, request.projectKey);
        }
        break;
      case 'analytics:previewImportBackup':
        if (session.tab === 'export' || session.tab === 'settings') {
          void this.exportArchive.importPortableBackup();
        }
        break;
      case 'analytics:commitImportBackup':
        if (session.tab === 'export' || session.tab === 'settings') {
          this.exportArchive.commitImportBackup(session, request.importSealId, request.overlapPolicy);
        }
        break;
      case 'analytics:syncProjectLedger':
        if (session.provider === 'compare') {
          void this.exportArchive.syncProjectLedger(session, request.projectKey);
        }
        break;
      case 'analytics:dataAction':
        if (session.tab === 'settings' &&
            (request.action === 'rebuildIndex' || request.action === 'clearAdvice' || request.action === 'clearByokKey' ||
              request.action === 'clearImportedBackups' || request.action === 'resetUi' || request.action === 'clearAllDerived')) {
          this.runDataAction(session, request.action, request.provider);
        }
        break;
      case 'analytics:refresh':
        if (!request.provider || request.provider === session.provider) {
          this.loadAccounts(session);
          this.startRefresh(session, 'manual');
        }
        break;
      case 'analytics:cancelIndexing':
        if (!request.provider || request.provider === session.provider) {
          this.stopRefresh(session);
          this.post(session, { type: 'analytics:feedback', scope: 'indexing', level: 'info', message: 'Indexing paused.' });
        }
        break;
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
      if (patch.advice) this.adviceController.invalidateConsent();
      session.preferences = preferences;
      session.preferencesLoaded = true;
      if (patch.enableAchievements) {
        void this.exportArchive.syncMilestones(session);
      }
      if (!preferences.autoRefreshExplorer) {
        clearTimeout(session.timer);
        delete session.timer;
      }
      this.post(session, { type: 'analytics:preferences', preferences });
      const needsContentBackfill = patch.enableContentAnalysis === true && session.provider === 'claude';
      if (reprojectActive) this.startRefresh(session, needsContentBackfill ? 'manual' : 'projection');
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
      if (action === 'clearAdvice' || action === 'clearByokKey' || action === 'clearAllDerived') {
        this.adviceController.invalidateConsent();
        if (session.tab === 'insights') this.adviceController.loadState(session);
      }
      if ((action === 'clearImportedBackups' || action === 'clearAllDerived') && session.provider === 'compare') {
        this.exportArchive.loadCrossProjects(session);
      }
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

  private collectLiveSnapshots(session: PanelSession): ProviderAnalyticsSnapshot[] {
    const snapshots: ProviderAnalyticsSnapshot[] = [];
    for (const provider of DEFAULT_PROVIDER_ORDER) {
      const snap = session.reader.liveSnapshot?.(provider) ?? session.reader.snapshot(provider);
      if (snap) snapshots.push(snap);
    }
    return snapshots;
  }

  private async collectSnapshotsWithHydration(session: PanelSession | undefined): Promise<ProviderAnalyticsSnapshot[]> {
    if (session) {
      if (typeof session.reader.hydrate === 'function') {
        const controller = new AbortController();
        for (const provider of DEFAULT_PROVIDER_ORDER) {
          if (session.reader.snapshot(provider)) continue;
          await session.reader.hydrate(provider, controller.signal).catch(() => undefined);
        }
      }
      return this.collectLoadedSnapshots(session);
    }
    const reader = this.createReader();
    const controller = new AbortController();
    try {
      const snapshots: ProviderAnalyticsSnapshot[] = [];
      for (const provider of DEFAULT_PROVIDER_ORDER) {
        const hydrated = typeof reader.hydrate === 'function'
          ? await reader.hydrate(provider, controller.signal).catch(() => undefined)
          : reader.snapshot(provider);
        if (hydrated) snapshots.push(hydrated);
      }
      return snapshots;
    } finally {
      reader.dispose();
    }
  }

  private async collectLiveSnapshotsWithHydration(session: PanelSession | undefined): Promise<ProviderAnalyticsSnapshot[]> {
    if (session) {
      if (typeof session.reader.hydrate === 'function') {
        const controller = new AbortController();
        for (const provider of DEFAULT_PROVIDER_ORDER) {
          if (session.reader.liveSnapshot?.(provider) ?? session.reader.snapshot(provider)) continue;
          await session.reader.hydrate(provider, controller.signal).catch(() => undefined);
        }
      }
      return this.collectLiveSnapshots(session);
    }
    const reader = this.createReader();
    const controller = new AbortController();
    try {
      const snapshots: ProviderAnalyticsSnapshot[] = [];
      for (const provider of DEFAULT_PROVIDER_ORDER) {
        if (typeof reader.hydrate === 'function') {
          await reader.hydrate(provider, controller.signal).catch(() => undefined);
        }
        const live = reader.liveSnapshot?.(provider) ?? reader.snapshot(provider);
        if (live) snapshots.push(live);
      }
      return snapshots;
    } finally {
      reader.dispose();
    }
  }

  private refreshImportedOverlay(session: PanelSession): void {
    if (typeof session.reader.reapplyImportedOverlay === 'function') {
      void session.reader.reapplyImportedOverlay().then(() => {
        if (!this.isVisible(session)) return;
        if (session.provider === 'compare') {
          this.post(session, { type: 'analytics:compare', compare: { providers: this.collectLoadedSnapshots(session) } });
          return;
        }
        const updated = session.reader.snapshot(session.provider);
        if (updated) this.sendSnapshot(session, updated);
      }, () => undefined);
      return;
    }
    for (const provider of indexedAnalyticsProviders) session.reader.invalidate(provider);
    if (this.isVisible(session)) this.startRefresh(session, 'projection');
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
      this.exportArchive.loadCrossProjects(session);
      this.startRefresh(session);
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
    if (tab === 'insights') this.adviceController.loadState(session);
    if (tab === 'milestones' && session.preferences.enableAchievements) void this.exportArchive.syncMilestones(session);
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
    if (session.provider === 'compare') this.exportArchive.loadCrossProjects(session);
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
    if (session.provider === 'compare') {
      for (const provider of DEFAULT_PROVIDER_ORDER) session.reader.cancel(provider);
    } else {
      session.reader.cancel(session.provider);
    }
  }

  private startRefresh(session: PanelSession, reason: RefreshReason = 'automatic'): void {
    if (!session.ready || !this.isVisible(session) || session.pass) return;
    if (session.provider === 'compare') {
      this.startCompareHydration(session, reason);
      return;
    }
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

  private startCompareHydration(session: PanelSession, reason: RefreshReason): void {
    if (typeof session.reader.hydrate !== 'function' && reason !== 'manual' && session.preferencesLoaded) return;
    clearTimeout(session.timer);
    delete session.timer;
    const pass = new AbortController();
    session.pass = pass;
    const isCurrent = () => this.isVisible(session) && session.pass === pass && session.provider === 'compare';
    void (async () => {
      if (!session.preferencesLoaded) {
        const preferences = await this.state.preferences().catch(() => undefined);
        if (!isCurrent()) return;
        if (preferences) {
          session.preferences = preferences;
          session.preferencesLoaded = true;
          this.post(session, { type: 'analytics:preferences', preferences });
        }
      }
      let updated = false;
      for (const provider of DEFAULT_PROVIDER_ORDER) {
        if (!isCurrent()) return;
        if (!session.reader.snapshot(provider) && typeof session.reader.hydrate === 'function') {
          const cached = await session.reader.hydrate(provider, pass.signal).catch(() => undefined);
          if (cached) updated = true;
        }
        if (reason === 'manual' && isCurrent() && typeof session.reader.refresh === 'function') {
          const refreshed = await session.reader.refresh(provider, () => undefined).catch(() => undefined);
          if (refreshed) updated = true;
        }
      }
      if (updated && isCurrent()) {
        this.post(session, { type: 'analytics:compare', compare: { providers: this.collectLoadedSnapshots(session) } });
        this.exportArchive.loadCrossProjects(session);
      }
    })().finally(() => {
      if (isCurrent()) delete session.pass;
    });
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
