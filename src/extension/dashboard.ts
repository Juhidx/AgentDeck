import * as vscode from 'vscode';
import { titleKey } from '../runtime/session-titles';
import { DEFAULT_PROVIDER_ORDER, normalizeProviderOrder, type Provider } from '../shared/providers';
import { quotaRefreshKey, type AccountQuotaCardSnapshot, type QuotaPercentMode, type QuotaRefreshResult,
  type QuotaRefreshTarget, type QuotaSample, type UsageQuotaSnapshot } from '../shared/quotas';
import { AccountPanelMessage, AccountPanelRequest, ContextTitleProvider, DashboardQuota, ExtensionToWebview,
  isSidebarRequestId, parseWebviewMessage, SavedQuotasUpdate, type HookCardsUpdate, type QuotaOptIns, type SidebarTab, type WebviewToExtension } from '../shared/rpc';
import { object } from '../shared/validation';
import { ActivityPanel, type ActivityStatus } from './activity';
import { dashboardHtml } from './dashboard-html';
import { projectQuotaPace, quotaSummaryText } from './quota-presentation';
import { RelayLogs } from './relay-logs';
import { RelayReview } from './relay-review';
import type { ChatTitleSettings, ExtensionSettingsService } from './settings';
import { errorFeedback } from './ui-feedback';

interface CardRefresh {
  target: QuotaRefreshTarget;
  reply(error?: string, code?: string): void;
}

interface SavedQuotaReading {
  card: AccountQuotaCardSnapshot;
  history: readonly QuotaSample[];
}

function projectSavedQuota({ card, history }: SavedQuotaReading, now: number): SavedQuotasUpdate['cards'][number] {
  return { ...card, pace: projectQuotaPace(card, history, now) };
}

export class Dashboard implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly refreshRequested = new vscode.EventEmitter<CardRefresh | undefined>();
  readonly onRefresh = this.refreshRequested.event;
  private readonly accountActionRequested = new vscode.EventEmitter<AccountPanelRequest>();
  readonly onAccountAction = this.accountActionRequested.event;
  private view: vscode.WebviewView | undefined;
  private viewReady = false;
  private tab: SidebarTab = 'quotas';
  private checkingHooks: Promise<HookCardsUpdate['providers']> | undefined;
  private viewDisposables: vscode.Disposable[] = [];
  private readonly quotas = new Map<UsageQuotaSnapshot['provider'], DashboardQuota>();
  private savedQuotas: SavedQuotasUpdate | undefined;
  private percentMode: QuotaPercentMode = 'used';
  private providerOrder: Provider[] = [...DEFAULT_PROVIDER_ORDER];
  private quotaOptIns: QuotaOptIns | undefined;
  private accountActionBusy = false;
  private analyticsEnabled = false;
  private titlePreferences: ChatTitleSettings;
  private maskChange: Promise<ChatTitleSettings> | undefined;
  private readonly activity: ActivityPanel;
  private activityStatus: ActivityStatus = { activeCount: 0, muted: false };
  private statusListener: ((status: ActivityStatus) => void) | undefined;
  private readonly relayReview = new RelayReview();
  private readonly relayLogs = new RelayLogs();

  constructor(private readonly extensionUri: vscode.Uri, antigravityRoots: () => string[],
    private readonly titleSettings: Pick<ExtensionSettingsService, 'chatTitles' | 'toggleMaskEmails'> &
      Partial<Pick<ExtensionSettingsService, 'setProviderOrder'>>,
    private readonly observeMessage?: (message: ExtensionToWebview) => void,
    private readonly inspectHookCards?: () => Promise<HookCardsUpdate['providers']>) {
    this.activity = new ActivityPanel(message => {
      if (message.type === 'live:update') this.setBadgeCount(message.activeCount);
      this.post(message);
    }, antigravityRoots);
    this.titlePreferences = titleSettings.chatTitles;
    this.activity.setTitleOptions(this.titlePreferences.enabled, this.titlePreferences.maskEmails);
  }

  updateChatTitleSettings(settings: ChatTitleSettings): void {
    const previous = this.titlePreferences;
    if (previous.enabled === settings.enabled && previous.maskEmails === settings.maskEmails) return;
    this.titlePreferences = settings;
    this.activity.setTitleOptions(settings.enabled, settings.maskEmails);
    if (previous.maskEmails !== settings.maskEmails) this.post({ type: 'ui:maskEmails', enabled: settings.maskEmails });
    this.publishContextTitles();
  }

  setAnalyticsEnabled(enabled: boolean): void {
    if (this.analyticsEnabled === enabled) return;
    this.analyticsEnabled = enabled;
    this.post({ type: 'ui:analyticsEnabled', enabled });
  }

  setFocused(focused: boolean): void {
    this.activity.setFocused(focused);
  }

  setPauseWhenUnfocused(pause: boolean): void {
    this.activity.setPauseWhenUnfocused(pause);
  }

  private readonly handleActivityStatus = (status: ActivityStatus): void => {
    this.activityStatus = status;
    this.updateViewBadge(status.activeCount);
    this.statusListener?.(status);
  };

  trackActivityStatus(listener: ((status: ActivityStatus) => void) | undefined): void {
    if (this.statusListener === listener) return;
    const wasTracking = this.statusListener !== undefined;
    this.statusListener = listener;
    this.activity.trackStatus(listener ? this.handleActivityStatus : undefined);
    if (wasTracking && listener) listener(this.activityStatus);
  }

  updateRelayQuotas(quotas: QuotaRefreshResult): void {
    this.activity.updateRelayQuotas(quotas);
  }

  toggleAlertSnooze(duration?: unknown): Promise<boolean | undefined> {
    return this.activity.toggleSnooze(duration);
  }

  resetTitles(): void {
    this.activity.resetTitles();
  }

  acceptWebviewRequest(input: WebviewToExtension): void {
    if (this.view) this.receive(this.view, input);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.releaseView();
    this.view = view;
    this.updateViewBadge();
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const messages = view.webview.onDidReceiveMessage((message: unknown) => this.receive(view, message));
    const visibility = view.onDidChangeVisibility(() => {
      if (this.view === view && this.viewReady) {
        this.activity.setVisible(view.visible);
        if (view.visible) {
          this.publishContextTitles();
          if (this.tab === 'quotas') void this.publishHookCards(view);
        }
      }
    });
    const disposal = view.onDidDispose(() => { if (this.view === view) this.releaseView(); });
    this.viewDisposables = [messages, visibility, disposal];

    const script = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'modules', 'dashboard.js'));
    const style = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'dashboard.css'));
    view.webview.html = dashboardHtml(view.webview.cspSource, script.toString(), style.toString());
  }

  private receive(view: vscode.WebviewView, input: unknown): void {
    if (this.view !== view) return;
    const request = parseWebviewMessage(input);
    if (request?.type === 'ready') {
      this.viewReady = true;
      this.selectTab(view, request.tab ?? 'quotas');
      this.sendSnapshot();
      this.activity.setVisible(view.visible);
      return;
    }
    if (!this.viewReady) return;
    if (!request) {
      this.rejectRequest(object(input));
      return;
    }
    switch (request.type) {
      case 'ui:openAnalytics': {
        if (!this.analyticsEnabled) break;
        const { type: _type, ...target } = request;
        void Promise.resolve(vscode.commands.executeCommand('agentDeck.openAnalytics', target)).catch(() => undefined);
        break;
      }
      case 'quotas:refresh':
        if (request.provider) this.refreshCard(view, request);
        else {
          this.refreshRequested.fire(undefined);
          void this.publishHookCards(view);
        }
        break;
      case 'accounts:action':
      case 'accounts:read':
      case 'accounts:patchPolicy':
        this.accountActionRequested.fire(request);
        break;
      case 'tab:select':
        this.selectTab(view, request.tab);
        break;
      case 'alerts:patchSettings':
        void this.activity.patchAlertSettings(request.patch)
          .then(() => this.post({ type: 'alerts:settingsResult', requestId: request.requestId, outcome: 'saved' }, view))
          .catch(error => this.post({
            type: 'alerts:settingsResult', requestId: request.requestId, outcome: 'failed',
            feedback: errorFeedback('alerts:settings', 'Could not save the alert setting.', error),
          }, view));
        break;
      case 'alerts:toggleSnooze':
        void this.toggleAlertSnooze(request.indefinite ? 'indefinite' : request.minutes)
          .then(() => this.post({ type: 'alerts:snoozeSaved' }, view))
          .catch(error => this.post(errorFeedback('alerts:snooze', 'Could not change alert mute or snooze.', error), view));
        break;
      case 'live:dismissSession':
        void this.activity.dismissRow(request);
        break;
      case 'relay:cancel':
        void this.activity.cancelRelayJob(request.jobId, request.cancelId, reply => this.post(reply, view));
        break;
      case 'relay:recover':
        void this.activity.recoverRelayJob(request.jobId, request.recoverId, reply => this.post(reply, view));
        break;
      case 'relay:logs':
        void this.relayLogs.open(() => this.activity.relayLogsTarget(request.jobId, request.logsId))
          .then(outcome => this.post({ type: 'relay:logsResult', jobId: request.jobId, outcome }, view));
        break;
      case 'relay:review':
        void this.relayReview.open(() => this.activity.relayReviewTarget(request.jobId, request.reviewId, 'review'))
          .then(outcome => this.post({ type: 'relay:reviewResult', jobId: request.jobId, outcome }, view));
        break;
      case 'relay:apply':
        void this.relayReview.apply(() => this.activity.relayReviewTarget(request.jobId, request.reviewId, 'apply'))
          .then(async outcome => {
            if (outcome === 'applied' || outcome === 'recovery_required') await this.activity.refreshRelayJobs();
            this.post({ type: 'relay:applyResult', jobId: request.jobId, outcome }, view);
          });
        break;
      case 'relay:abandon':
        void this.relayReview.abandon(() => this.activity.relayReviewTarget(request.jobId, request.reviewId, 'abandon'))
          .then(async outcome => {
            if (outcome === 'abandoned' || outcome === 'cleanup_pending' ||
                outcome === 'already_applied' || outcome === 'recovery_required') await this.activity.refreshRelayJobs();
            this.post({ type: 'relay:abandonResult', jobId: request.jobId, outcome }, view);
          });
        break;
      case 'copilot:signIn':
        void Promise.resolve(vscode.commands.executeCommand('agentDeck.copilot.signIn')).catch(error =>
          this.post(errorFeedback('copilot', 'Could not connect to GitHub.', error), view));
        break;
      case 'live:titleSettings':
        void Promise.resolve(vscode.commands.executeCommand('workbench.action.openSettings', 'agentDeck.live')).catch(error =>
          this.post(errorFeedback('live', 'Could not open chat title settings.', error), view));
        break;
      case 'ui:toggleMaskEmails':
        void this.changeMaskEmails(view);
        break;
      case 'ui:togglePercentMode':
        void this.changePercentMode(view);
        break;
      case 'ui:setProviderOrder':
        void this.changeProviderOrder(view, request.order);
        break;
      case 'ui:openSettings': {
        const search = ['@ext:juhidx.agentdeck', request.query].filter(Boolean).join(' ');
        void Promise.resolve(vscode.commands.executeCommand('workbench.action.openSettings', search)).catch(error =>
          this.post(errorFeedback('settings', 'Could not open AgentDeck settings.', error), view));
        break;
      }
      case 'ui:showDiagnostics':
        void Promise.resolve(vscode.commands.executeCommand('agentDeck.showDiagnostics')).catch(error =>
          this.post(errorFeedback('diagnostics', 'Could not open AgentDeck diagnostics.', error), view));
        break;
      case 'ui:openHookSetup':
        void Promise.resolve(vscode.commands.executeCommand('markdown.showPreview',
          vscode.Uri.joinPath(this.extensionUri, 'docs', 'HOOK-MIGRATION.md'))).catch(error =>
          this.post(errorFeedback('hookSetup', 'Could not open the hook setup guide.', error), view));
        break;
      case 'ui:copySummary':
        void this.copySummary(view);
        break;
    }
  }

  private refreshCard(view: vscode.WebviewView, request: QuotaRefreshTarget): void {
    const target: QuotaRefreshTarget = request.accountId === undefined ? { provider: request.provider } :
      { provider: request.provider, accountId: request.accountId };
    const reply = (error?: string, code?: string) => this.post({
      type: 'quotas:refreshResult', target, ...(error && { error, ...(code && { code }) }),
    }, view);
    const known = target.accountId === undefined ? this.quotas.has(target.provider) :
      this.savedQuotas?.cards.some(card => card.provider === target.provider && card.accountId === target.accountId);
    if (known) this.refreshRequested.fire({ target, reply });
    else reply('This quota card is no longer available.');
  }

  private selectTab(view: vscode.WebviewView, tab: SidebarTab): void {
    this.tab = tab;
    this.activity.selectTab(tab);
    if (tab === 'quotas' && view.visible) void this.publishHookCards(view);
  }

  private async publishHookCards(view: vscode.WebviewView): Promise<void> {
    if (!this.inspectHookCards) return;
    const inspection = this.checkingHooks ??= Promise.resolve().then(this.inspectHookCards);
    try {
      this.post({ type: 'quotas:hookStatus', providers: await inspection }, view);
    } catch {
      this.post({ type: 'quotas:hookStatus', providers: { cursor: 'unreadable', kimi: 'unreadable' } }, view);
    } finally {
      if (this.checkingHooks === inspection) this.checkingHooks = undefined;
    }
  }

  private async changePercentMode(view: vscode.WebviewView): Promise<void> {
    try {
      await vscode.commands.executeCommand('agentDeck.togglePercentMode');
      this.post({ type: 'ui:percentModeSaved' }, view);
    } catch (error) {
      this.post(errorFeedback('quotaDisplay', 'Could not change the quota percentage display.', error), view);
    }
  }

  private async changeProviderOrder(view: vscode.WebviewView, order: readonly Provider[]): Promise<void> {
    const normalized = normalizeProviderOrder(order);
    try {
      const saved = this.titleSettings.setProviderOrder ? await this.titleSettings.setProviderOrder(normalized) : normalized;
      this.updateProviderOrder(saved);
    } catch (error) {
      this.post(errorFeedback('quotaDisplay', 'Could not save the provider order.', error), view);
      this.post({ type: 'ui:providerOrder', order: this.providerOrder }, view);
    }
  }

  private async copySummary(view: vscode.WebviewView): Promise<void> {
    try {
      const summary = quotaSummaryText(this.quotas, this.savedQuotas?.cards ?? [], this.percentMode);
      await vscode.env.clipboard.writeText(summary);
      this.post({ type: 'ui:feedback', scope: 'summary', level: 'info', message: 'Quota summary copied.' }, view);
    } catch (error) {
      this.post(errorFeedback('summary', 'Could not copy the quota summary.', error), view);
    }
  }

  private async changeMaskEmails(view: vscode.WebviewView): Promise<void> {
    const change = this.maskChange ??= Promise.resolve().then(() => this.titleSettings.toggleMaskEmails());
    try {
      this.updateChatTitleSettings(await change);
      this.post({ type: 'ui:maskEmailsSaved' }, view);
    } catch (error) {
      this.post(errorFeedback('privacy', 'Could not change email masking.', error), view);
    } finally {
      if (this.maskChange === change) this.maskChange = undefined;
    }
  }

  private rejectRequest(input: Record<string, unknown> | undefined): void {
    const type = input?.type;
    if (type === 'alerts:patchSettings' && isSidebarRequestId(input?.requestId)) {
      this.post({
        type: 'alerts:settingsResult', requestId: input.requestId, outcome: 'failed',
        feedback: errorFeedback('alerts:settings', 'Could not save an invalid alert setting.'),
      });
    } else if (type === 'alerts:toggleSnooze') {
      this.post(errorFeedback('alerts:snooze', 'Choose a positive whole number of minutes or snooze until resumed.'));
    } else if (type === 'accounts:read') {
      this.post({ type: 'accounts:readRejected' });
    } else if (type === 'accounts:action' || type === 'accounts:patchPolicy') {
      this.post(errorFeedback('accounts', 'Invalid account request.'));
      this.post({ type: 'accounts:busy', busy: this.accountActionBusy });
    }
  }

  private post(message: ExtensionToWebview, view = this.view): void {
    if (!view || view !== this.view || !this.viewReady) return;
    try {
      void Promise.resolve(view.webview.postMessage(message)).catch(() => undefined);
      this.observeMessage?.(message);
    } catch {
      // The editor can dispose the backed webview while a message is in flight.
    }
  }

  updateProviderSavedAccounts(provider: QuotaRefreshTarget['provider'], readings: SavedQuotaReading[]): void {
    const previous = this.savedQuotas;
    if (!readings.length && !previous?.cards.some(card => card.provider === provider)) return;
    const now = Date.now();
    const cards = [
      ...(previous?.cards.filter(card => card.provider !== provider) ?? []),
      ...readings.map(reading => projectSavedQuota(reading, now)),
    ];
    const progress: SavedQuotasUpdate = { type: 'quotas:update', cards };
    this.savedQuotas = { ...previous, ...progress };
    this.post(progress);
  }

  updateSavedAccounts(readings: SavedQuotaReading[], target?: QuotaRefreshTarget): void {
    const now = Date.now();
    const previousCards = new Map(this.savedQuotas?.cards.map(card => [quotaRefreshKey(card), card]));
    const cards = readings.map(reading => {
      const { card } = reading;
      if (target && (target.provider !== card.provider || (target.accountId && target.accountId !== card.accountId))) {
        const previous = previousCards.get(quotaRefreshKey(card));
        if (previous) return previous;
      }
      return projectSavedQuota(reading, now);
    });
    this.savedQuotas = { type: 'quotas:update', cards,
      updatedAt: (target && this.savedQuotas?.updatedAt) || new Date(now).toISOString() };
    this.post(target ? { ...this.savedQuotas, targeted: true } : this.savedQuotas);
  }

  updatePercentMode(percentMode: QuotaPercentMode): void {
    if (this.percentMode === percentMode) return;
    this.percentMode = percentMode;
    this.post({ type: 'quotas:display', percentMode });
  }

  updateProviderOrder(order: readonly Provider[]): void {
    const normalized = normalizeProviderOrder(order);
    if (normalized.length === this.providerOrder.length && normalized.every((provider, index) => provider === this.providerOrder[index])) {
      return;
    }
    this.providerOrder = normalized;
    this.post({ type: 'ui:providerOrder', order: normalized });
  }

  updateQuotaOptIns(optIns: QuotaOptIns): void {
    if (this.quotaOptIns?.codexResetGrants === optIns.codexResetGrants &&
        this.quotaOptIns.claudeUsageLimits === optIns.claudeUsageLimits) return;
    this.quotaOptIns = optIns;
    this.post({ type: 'quotas:optIns', ...optIns });
  }

  update(snapshot: UsageQuotaSnapshot, history: readonly QuotaSample[] = []): void {
    const message = { ...snapshot, pace: projectQuotaPace(snapshot, history) };
    this.quotas.set(snapshot.provider, message);
    this.post({ type: 'quotas:profile', snapshot: message });
    if (snapshot.provider !== 'copilot') this.activity.updateContext(snapshot);
    if (snapshot.provider === 'codex' || snapshot.provider === 'antigravity') this.publishContextTitles(snapshot.provider);
  }

  refreshFailed(error: unknown): void {
    this.post(errorFeedback('quotas', 'Quota refresh failed. Try again.', error));
  }

  publishAccountMessage(message: AccountPanelMessage): void {
    if (message.type === 'accounts:busy') this.accountActionBusy = message.busy;
    this.post(message);
  }

  dispose(): void {
    this.activity.dispose();
    this.releaseView();
    this.relayReview.dispose();
    this.relayLogs.dispose();
    this.refreshRequested.dispose();
    this.accountActionRequested.dispose();
  }

  private setBadgeCount(activeCount: number): void {
    if (activeCount !== this.activityStatus.activeCount) {
      this.activityStatus = { ...this.activityStatus, activeCount };
    }
    this.updateViewBadge(activeCount);
  }

  private updateViewBadge(activeCount = this.activityStatus.activeCount): void {
    if (!this.view) return;
    this.view.badge = activeCount > 0
      ? { value: activeCount, tooltip: `${activeCount} active or waiting ${activeCount === 1 ? 'session' : 'sessions'}` }
      : undefined;
  }

  private releaseView(): void {
    this.viewReady = false;
    this.view = undefined;
    for (const listener of this.viewDisposables.splice(0)) listener.dispose();
    this.activity.setVisible(false);
  }

  private sendSnapshot(): void {
    if (this.analyticsEnabled) this.post({ type: 'ui:analyticsEnabled', enabled: true });
    this.post({ type: 'quotas:display', percentMode: this.percentMode });
    if (this.quotaOptIns) this.post({ type: 'quotas:optIns', ...this.quotaOptIns });
    for (const snapshot of this.quotas.values()) this.post({ type: 'quotas:profile', snapshot });
    if (this.savedQuotas) this.post(this.savedQuotas);
    this.post({ type: 'ui:maskEmails', enabled: this.titlePreferences.maskEmails });
    this.post({ type: 'ui:providerOrder', order: this.providerOrder });
    this.publishAccountMessage({ type: 'accounts:busy', busy: this.accountActionBusy });
    this.publishContextTitles();
  }

  private publishContextTitles(provider?: ContextTitleProvider): void {
    if (!provider) {
      this.publishContextTitles('codex');
      this.publishContextTitles('antigravity');
      return;
    }
    const view = this.view;
    const snapshot = this.quotas.get(provider);
    if (!this.viewReady || !view?.visible || !snapshot || (snapshot.provider !== 'codex' && snapshot.provider !== 'antigravity') ||
        snapshot.status !== 'available' || !snapshot.context) return;
    const candidates = snapshot.context.conversations.map(({ sessionId }) => ({ provider, sessionId }));
    void this.activity.readTitles(candidates).then(matches => {
      if (!matches || this.view !== view || !view.visible || snapshot !== this.quotas.get(provider)) return;
      const entries: Array<[string, string]> = candidates.flatMap(candidate => {
        const title = matches.get(titleKey(candidate));
        return title ? [[candidate.sessionId, title]] : [];
      });
      const titles: Record<string, string> = Object.fromEntries(entries);
      this.post({ type: 'quotas:contextTitles', provider, titles }, view);
    }).catch(() => undefined);
  }
}
