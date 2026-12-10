import * as vscode from 'vscode';
import { titleKey } from '../runtime/session-titles';
import { multiAccountProviders } from '../shared/accounts';
import { DEFAULT_PROVIDER_ORDER, normalizeProviderOrder, PROVIDER_CATALOG, type Provider } from '../shared/providers';
import { quotaRefreshKey, type AccountQuotaCardSnapshot, type QuotaPercentMode, type QuotaRefreshResult,
  type QuotaRefreshTarget, type QuotaSample, type UsageQuotaSnapshot } from '../shared/quotas';
import { AccountPanelMessage, AccountPanelRequest, ContextTitleProvider, DashboardQuota, ExtensionToWebview,
  isSidebarRequestId, parseWebviewMessage, SavedQuotasUpdate, type HookCardsUpdate, type QuotaOptIns, type SidebarTab, type WebviewToExtension } from '../shared/rpc';
import { object } from '../shared/validation';
import { ActivityPanel, type ActivityStatus } from './activity';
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

function dashboardHtml(source: string, script: string, style: string): string {
  const graphIcon = '<svg class="ui-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 2.5v11h11M5.5 10l2.5-3 2 1.5 3-4"/></svg>';
  const refreshIcon = '<svg class="ui-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7"/><path d="M13.5 2.5v2.8h-2.8"/></svg>';
  const eyeIcon = '<svg class="ui-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4-6.5-4-6.5-4Z"/><circle cx="8" cy="8" r="2"/></svg>';
  const gearIcon = '<svg class="ui-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="2.2"/><path d="M12.9 9.7a1.1 1.1 0 0 0 .2 1.2l.04.04a1.3 1.3 0 1 1-1.84 1.84l-.04-.04a1.1 1.1 0 0 0-1.2-.2 1.1 1.1 0 0 0-.66 1v.12a1.3 1.3 0 1 1-2.6 0v-.06a1.1 1.1 0 0 0-.72-1 1.1 1.1 0 0 0-1.2.2l-.04.04a1.3 1.3 0 1 1-1.84-1.84l.04-.04a1.1 1.1 0 0 0 .2-1.2 1.1 1.1 0 0 0-1-.66H2.2a1.3 1.3 0 1 1 0-2.6h.06a1.1 1.1 0 0 0 1-.72 1.1 1.1 0 0 0-.2-1.2l-.04-.04a1.3 1.3 0 1 1 1.84-1.84l.04.04a1.1 1.1 0 0 0 1.2.2h.05a1.1 1.1 0 0 0 .66-1V2.2a1.3 1.3 0 1 1 2.6 0v.06a1.1 1.1 0 0 0 .66 1 1.1 1.1 0 0 0 1.2-.2l.04-.04a1.3 1.3 0 1 1 1.84 1.84l-.04.04a1.1 1.1 0 0 0-.2 1.2v.05a1.1 1.1 0 0 0 1 .66h.12a1.3 1.3 0 1 1 0 2.6h-.06a1.1 1.1 0 0 0-1 .66Z"/></svg>';
  const reorderBar = (provider: Provider) => `<div class="provider-reorder-bar">
    <span class="provider-reorder-label">${PROVIDER_CATALOG[provider].name}</span>
    <button type="button" class="icon-button reorder-move" data-move-provider="${provider}" data-direction="-1" aria-label="Move ${PROVIDER_CATALOG[provider].name} up" title="Move up">↑</button>
    <button type="button" class="icon-button reorder-move" data-move-provider="${provider}" data-direction="1" aria-label="Move ${PROVIDER_CATALOG[provider].name} down" title="Move down">↓</button>
  </div>`;
  const accountButtons = multiAccountProviders.map((provider, index) =>
    `<button type="button" data-provider="${provider}" aria-pressed="${index === 0}">${PROVIDER_CATALOG[provider].name}</button>`).join('\n');
  const liveButtons = Object.values(PROVIDER_CATALOG).map(({ id, name, shortName, monogram }) =>
    id === 'antigravity'
      ? `<button type="button" data-provider="${id}" aria-label="${monogram} (${name})" aria-pressed="false">${monogram}</button>`
      : `<button type="button" data-provider="${id}" aria-label="${name}" aria-pressed="false">${shortName}</button>`).join('\n');
  const alertProviders = Object.values(PROVIDER_CATALOG).map(({ id, name }) =>
    `<option value="${id}">${name}</option>`).join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${source}; style-src ${source};">
  <link rel="stylesheet" href="${style}">
  <script type="module" src="${script}"></script>
  <title>AgentDeck</title>
</head>
<body>
  <div class="dashboard-content">
  <header id="dashboard-toolbar" class="dashboard-actions dashboard-toolbar" aria-label="AgentDeck controls">
    <span class="brand-title">AGENTDECK</span>
    <div class="toolbar-icons">
      <button id="refresh" class="icon-button" type="button" title="Refresh all providers and accounts" aria-label="Refresh all providers and accounts">${refreshIcon}</button>
      <button id="open-analytics" class="icon-button" type="button" title="Open Usage Analytics" aria-label="Open Usage Analytics" hidden>${graphIcon}</button>
      <select id="alert-quick-control" class="toolbar-select" aria-label="Mute or snooze alerts">
        <option value="" selected disabled>Alerts</option>
        <option value="toggle">Mute alerts</option>
        <option value="15">Snooze for 15 minutes</option>
        <option value="30">Snooze for 30 minutes</option>
        <option value="60">Snooze for 1 hour</option>
        <option value="indefinite">Snooze until resumed</option>
      </select>
      <button id="mask-emails" class="icon-button" type="button" aria-pressed="false"
        title="Mask email addresses in conversation titles" aria-label="Mask email addresses in conversation titles" disabled>${eyeIcon}</button>
      <button id="open-settings" class="icon-button" type="button" title="Open AgentDeck settings" aria-label="Open AgentDeck settings">${gearIcon}</button>
    </div>
    <p id="refresh-feedback" class="muted feedback" role="status"></p>
    <p id="settings-feedback" class="muted feedback" role="status"></p>
    <p id="privacy-feedback" class="muted feedback" role="status"></p>
  </header>
  <nav role="tablist" aria-label="AgentDeck sections">
    <button id="tab-quotas" type="button" role="tab" aria-controls="quotas" aria-selected="true">Quotas</button>
    <button id="tab-live" type="button" role="tab" aria-controls="live" aria-selected="false" tabindex="-1">Live <span id="live-count" class="badge" hidden></span></button>
    <button id="tab-alerts" type="button" role="tab" aria-controls="alerts" aria-selected="false" tabindex="-1">Alerts</button>
    <button id="tab-relay" type="button" role="tab" aria-controls="relay" aria-selected="false" tabindex="-1">Relay <span id="relay-count" class="badge" aria-hidden="true" hidden></span></button>
  </nav>
  <main>
    <section id="quotas" role="tabpanel" aria-labelledby="tab-quotas">
      <div id="quota-overview">
        <header><h2>Quota usage</h2><div class="account-toolbar">
          <button id="toggle-percent-mode" class="dashboard-button" type="button" disabled>Show left instead</button>
          <button id="toggle-reorder-providers" class="dashboard-button" type="button" aria-pressed="false">Reorder</button>
          <button id="open-accounts" class="account-control" type="button" aria-controls="accounts-panel" aria-expanded="false">Accounts</button>
        </div></header>
        <p id="quota-display-feedback" class="muted feedback" role="status"></p>
        <p id="quota-card-refresh-feedback" class="muted feedback" role="status"></p>
        <div id="quota-cards" class="quota-cards">
        <section id="codex-quota" class="provider-group" data-provider-section="codex" aria-label="${PROVIDER_CATALOG.codex.name}">
          ${reorderBar('codex')}
          <div id="codex-opt-in" class="opt-in-notice" hidden>
            <p class="muted">ChatGPT reset grants are off. AgentDeck still reads local Codex session logs.</p>
            <div class="quota-card-actions">
              <button id="codex-grant-settings" type="button" class="dashboard-button">Codex grant settings</button>
            </div>
          </div>
          <div id="codex-cards" class="quota-card-list"></div>
        </section>
        <section id="claude-quota" class="provider-group" data-provider-section="claude" aria-label="${PROVIDER_CATALOG.claude.name}">
          ${reorderBar('claude')}
          <div id="claude-opt-in" class="opt-in-notice" hidden>
            <p class="muted">OAuth usage-limit requests are off. AgentDeck can still read the local Claude Code status line.</p>
            <div class="quota-card-actions">
              <button id="claude-usage-settings" type="button" class="dashboard-button">Claude usage settings</button>
            </div>
          </div>
          <div id="claude-cards" class="quota-card-list"></div>
        </section>
        <section id="copilot-quota" class="provider-group" data-provider-section="copilot" aria-label="${PROVIDER_CATALOG.copilot.name}" hidden>
          ${reorderBar('copilot')}
          <div id="copilot-cards" class="quota-card-list"></div>
        </section>
        <section id="antigravity-quota" class="provider-group" data-provider-section="antigravity" aria-label="${PROVIDER_CATALOG.antigravity.name}" hidden>
          ${reorderBar('antigravity')}
          <div id="antigravity-cards" class="quota-card-list"></div>
        </section>
        ${(['cursor', 'kimi'] as const).map(provider => `
          <section class="provider-section hook-provider-section" data-provider-section="${provider}" aria-labelledby="${provider}-hooks-heading">
            ${reorderBar(provider)}
            <div class="hook-provider-row">
              <span class="provider-badge" data-provider="${provider}" aria-hidden="true">${PROVIDER_CATALOG[provider].monogram}</span>
              <h3 id="${provider}-hooks-heading">${PROVIDER_CATALOG[provider].name}</h3>
              <span id="${provider}-activity" class="muted hook-provider-status" role="status">Checking user hooks…</span>
              <button id="${provider}-hook-setup" class="dashboard-button" type="button" aria-label="Open ${PROVIDER_CATALOG[provider].name} hook setup guide" hidden>Setup</button>
            </div>
          </section>`).join('')}
        </div>
        <p id="hook-setup-feedback" class="muted feedback" role="status"></p>
      </div>
      <section id="accounts-panel" aria-labelledby="accounts-heading" hidden>
        <header class="accounts-header"><h2 id="accounts-heading">Accounts</h2><button id="back-to-quotas" class="account-control" type="button">Back to Quotas</button></header>
        <div id="account-providers" class="filters" role="group" aria-label="Account provider">
          ${accountButtons}
        </div>
        <div class="account-toolbar">
          <button id="sign-in-codex" class="account-control" type="button">Add via OAuth…</button>
          <button id="sign-in-antigravity" class="account-control" type="button" hidden>Sign In With Another Account…</button>
          <button id="import-current" class="account-control" type="button">Import Current</button>
          <button id="import-legacy" class="account-control" type="button">Import Codex JSON…</button>
        </div>
        <p id="account-action-feedback" class="muted feedback" role="status"></p>
        <h3 id="saved-accounts-heading">Saved accounts</h3>
        <ul id="managed-accounts" class="session-list managed-accounts" aria-labelledby="saved-accounts-heading"></ul>
        <p id="account-details-feedback" class="muted feedback" role="status"></p>
        <form id="auto-switch" class="auto-switch">
          <fieldset id="auto-switch-fields" disabled>
            <legend>Auto-switch</legend>
            <label><input type="checkbox" id="policy-enabled" name="enabled"> Enable when quota is low</label>
            <label>Weekly quota left (%) <input type="number" id="policy-weeklyRemainingThreshold" name="weeklyRemainingThreshold" min="0" max="100" step="any" required></label>
            <label>5-hour quota left (%) <input type="number" id="policy-fiveHourRemainingThreshold" name="fiveHourRemainingThreshold" min="0" max="100" step="any" placeholder="Off"></label>
            <p class="muted">Set a threshold to 0 to ignore that window.</p>
            <label>Lock duration (minutes) <input type="number" id="policy-lockDurationMinutes" name="lockDurationMinutes" min="0" max="9007199254740991" step="1" required></label>
            <label id="codex-token-refresh-control" title="Refresh eligible inactive Codex sign-ins nearing expiry. Use this only when AgentDeck manages those sign-ins.">
              <input type="checkbox" id="policy-codexBackgroundTokenRefresh" name="codexBackgroundTokenRefresh"> Refresh inactive Codex tokens
            </label>
            <label id="codex-desktop-restart-control" title="After an account change, Auto asks the running desktop app to quit and reopens it after it exits.">Codex desktop restart
              <select id="policy-codexDesktopRestart" name="codexDesktopRestart">
                <option value="off">Off</option>
                <option value="manual" selected>Manual</option>
                <option value="auto">Auto</option>
              </select>
            </label>
            <button type="submit" class="account-control">Save Account Settings</button>
            <button id="account-lock" class="account-control" type="button" disabled>Lock Auto-Switch</button>
          </fieldset>
          <p id="account-lock-status" class="muted feedback" role="status"></p>
          <p id="auto-switch-feedback" class="muted feedback" role="status"></p>
        </form>
        <div id="account-backup-controls">
          <h3>Backups</h3>
          <button id="backup-current" class="account-control" type="button">Back Up Current</button>
          <div class="account-restore">
            <label for="account-backups">Saved backup</label>
            <select id="account-backups" disabled><option value="">No backups</option></select>
            <button id="restore-backup" class="account-control" type="button" disabled>Restore</button>
          </div>
        </div>
      </section>
    </section>
    <section id="live" role="tabpanel" aria-labelledby="tab-live" hidden>
      <header><h2>Sessions</h2><button type="button" id="title-settings" class="dashboard-button">Chat title settings</button></header>
      <div class="filters" id="live-filter" role="group" aria-label="Filter sessions by provider">
        <button type="button" data-provider="all" aria-pressed="true">All</button>
        ${liveButtons}
      </div>
      <div id="live-sessions">Reading local events…</div>
      <p id="live-feedback" class="muted feedback" role="status"></p>
      <p id="live-relay-feedback" class="muted feedback" role="status"></p>
    </section>
    <section id="alerts" role="tabpanel" aria-labelledby="tab-alerts" hidden>
      <h2>Notifications</h2>
      <form id="alert-settings" class="alert-settings">
        <label><input type="checkbox" name="desktopEnabled"> Desktop alerts</label>
        <label><input type="checkbox" name="muted"> Mute</label>
        <label><input type="checkbox" name="sound"> Sound</label>
        <label><input type="checkbox" name="suppressWhenEditorFocused"> Suppress popups while VS Code is focused</label>
        <label>Minimum turn duration (seconds) <input type="number" name="minimumDurationSeconds" min="0" max="3600" step="1" required></label>
        <fieldset>
          <legend>Alert categories</legend>
          <label><input type="checkbox" name="completion"> Completion</label>
          <label><input type="checkbox" name="input"> Input</label>
          <label><input type="checkbox" name="failure"> Failure</label>
          <label><input type="checkbox" name="quotaReset"> 5-hour and weekly quota resets</label>
          <label><input type="checkbox" name="lowQuota"> Low quota</label>
          <label><input type="checkbox" name="autoSwitch"> Automatic account switches</label>
          <label><input type="checkbox" name="relayJob"> Relay job outcomes</label>
        </fieldset>
        <p id="alert-feedback" class="muted feedback" role="status"></p>
      </form>
      <header class="history-heading"><h2>History</h2>
        <select id="alert-filter" aria-label="Filter alert history by category"><option value="all">All categories</option><option value="input">Input</option><option value="completion">Completion</option><option value="failure">Failure</option><option value="quotaReset">Quota resets</option><option value="lowQuota">Low quota</option><option value="autoSwitch">Automatic account switches</option><option value="relayJob">Relay job outcomes</option></select>
        <select id="alert-provider-filter" aria-label="Filter alert history by provider"><option value="all">All providers</option>${alertProviders}</select>
      </header>
      <div id="alert-history">Reading alert history…</div>
      <p id="alert-history-feedback" class="muted feedback" role="status"></p>
    </section>
    <section id="relay" role="tabpanel" aria-labelledby="tab-relay" hidden>
      <h2>MCP adapters</h2>
      <p id="relay-health-loading" class="muted" role="status">Checking local adapters…</p>
      <ul id="relay-health" class="relay-health" aria-label="MCP adapter health"></ul>
      <section id="relay-quota-advisory" class="relay-advisory" aria-label="Relay quota advisory" hidden>
        <p>Weekly quota is getting low. Check Accounts before starting heavy Relay work.</p>
        <ul id="relay-quota-list" aria-live="polite"></ul>
        <button id="relay-quota-accounts" class="dashboard-button" type="button">Open Accounts</button>
      </section>
      <h2>Durable jobs</h2>
      <p id="relay-status" class="muted" role="status">Reading local Relay jobs…</p>
      <p id="relay-feedback" class="muted feedback" role="status"></p>
      <ul id="relay-jobs" class="session-list"></ul>
    </section>
  </main>
  <footer class="dashboard-actions dashboard-footer">
    <time id="quota-updated" class="muted" hidden></time>
    <button id="copy-summary" class="footer-link" type="button">Copy summary</button>
    <button id="open-diagnostics" class="footer-link" type="button">Diagnostics</button>
    <p id="summary-feedback" class="muted feedback" role="status"></p>
    <p id="diagnostics-feedback" class="muted feedback" role="status"></p>
  </footer>
  </div>
  <section class="alert-strip" aria-label="Alert status">
    <button id="alert-strip-summary" type="button" aria-label="Open Alerts" aria-controls="alerts">Reading alert status…</button>
    <button id="alert-strip-toggle" class="dashboard-button" type="button" disabled>Mute alerts</button>
    <p id="alert-quick-feedback" class="muted feedback" role="status"></p>
  </section>
</body>
</html>`;
}
