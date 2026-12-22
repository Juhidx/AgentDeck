import { DEFAULT_PROVIDER_ORDER, isProvider, PROVIDER_CATALOG, type Provider } from '../../shared/providers.js';
import { quotaPoolName } from '../../shared/quotas.js';
import { multiAccountProviders, type AccountSummary, type MultiAccountProvider } from '../../shared/accounts.js';
import { defaultAnalyticsPreferences } from '../../shared/analytics-preferences.js';
import { implementedAnalyticsTabs, isImplementedAnalyticsTab, type ImplementedAnalyticsTab } from '../../shared/analytics-rpc.js';
import { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import type { AnalyticsPreferences, IndexingProgress, ProviderAnalyticsSnapshot } from '../../shared/analytics.js';
import type { AnalyticsExtensionToWebview, AnalyticsWebviewToExtension } from '../../shared/rpc.js';
import { element } from '../dom.js';
import { keyed, patch } from '../patch.js';
import { QuotaEvidenceView } from './quota-evidence.js';
import { AnalyticsTabList } from './tab-list.js';
import { UsageFormat } from './usage-components.js';
import { AnalyticsViewRegistry, providerOverview } from './usage-views.js';
import { AnalyticsViewStore } from './view-store.js';

export type ExplorerProvider = Provider | 'compare';
const explorerProviders: readonly ExplorerProvider[] = [...DEFAULT_PROVIDER_ORDER, 'compare'];

export interface ExplorerVsCodeApi {
  postMessage(message: AnalyticsWebviewToExtension): void;
  setState(state: { provider: ExplorerProvider; accountId: string; tab: ImplementedAnalyticsTab }): void;
}

export class AnalyticsExplorer {
  private readonly calendarTimer = window.setInterval(() => {
    this.renderAccounts();
    if (this.timeline && !this.timeline.projection.includes(Date.now(), 'today')) this.queueView();
  }, 30_000);
  private readonly accountStrip = element('accounts', HTMLElement);
  private readonly accountScope = element('account-scope', HTMLElement);
  private readonly providerTabs: AnalyticsTabList<ExplorerProvider>;
  private readonly viewTabs: AnalyticsTabList<ImplementedAnalyticsTab>;
  private readonly store = new AnalyticsViewStore();
  private readonly views: AnalyticsViewRegistry;
  private readonly quotaEvidence = new QuotaEvidenceView();
  private readonly refresh = element('refresh', HTMLButtonElement);
  private readonly cancel = element('cancel', HTMLButtonElement);
  private readonly status = element('status', HTMLElement);
  private readonly view = element('analytics-view', HTMLElement);
  private readonly snapshots = new Map<Provider, ProviderAnalyticsSnapshot>();
  private readonly number = new Intl.NumberFormat();
  private readonly onMessage = (event: MessageEvent<AnalyticsExtensionToWebview>) => this.receive(event.data);
  private readonly onScroll = () => { this.lastScroll = performance.now(); };
  private readonly onRefreshClick = () => this.vscode.postMessage({ type: 'analytics:refresh' });
  private readonly onCancelClick = () => this.vscode.postMessage({ type: 'analytics:cancelIndexing' });
  private activeProvider: ExplorerProvider = 'codex';
  private activeTab: ImplementedAnalyticsTab = 'today';
  private activeAccountId = 'all';
  private preferences = defaultAnalyticsPreferences();
  private cachedFormat?: { preferences: AnalyticsPreferences; format: UsageFormat };
  private timeline?: { snapshot: ProviderAnalyticsSnapshot; timeZone: string; projection: AnalyticsTimeline };
  private quotaHistory: Extract<AnalyticsExtensionToWebview, { type: 'analytics:quotaHistory' }>['outcome'] | undefined;
  private weeklyValue: Extract<AnalyticsExtensionToWebview, { type: 'analytics:weeklyValue' }>['outcome'] | undefined;
  private lastScroll = -Infinity;
  private renderQueuedAt = 0;
  private timer: number | undefined;
  private accounts: Record<MultiAccountProvider, AccountSummary[]> = { codex: [], claude: [], antigravity: [] };
  private disposed = false;

  constructor(private readonly vscode: ExplorerVsCodeApi) {
    this.views = new AnalyticsViewRegistry({
      store: this.store,
      sendSessionAction: request => this.vscode.postMessage(request),
      setProjectGrouping: projectGrouping => this.vscode.postMessage({ type: 'analytics:patchPreferences', patch: { projectGrouping } }),
      sendSettingsAction: request => this.vscode.postMessage(request),
      sendInsightsAction: request => this.vscode.postMessage(request),
      sendExportAction: request => this.vscode.postMessage(request),
      sendMilestonesAction: request => this.vscode.postMessage(request),
      openProvider: provider => this.vscode.postMessage({ type: 'analytics:selectProvider', provider }),
      openExport: () => {
        const firstProvider = DEFAULT_PROVIDER_ORDER.find(id => this.snapshots.has(id)) ?? 'codex';
        this.vscode.postMessage({ type: 'analytics:selectProvider', provider: firstProvider });
        this.vscode.postMessage({ type: 'analytics:selectTab', tab: 'export' });
      },
      exportProject: projectKey => this.vscode.postMessage({ type: 'analytics:exportBackup', scope: 'project', projectKey }),
      syncProjectLedger: projectKey => this.vscode.postMessage({ type: 'analytics:syncProjectLedger', projectKey }),
    });
    this.providerTabs = new AnalyticsTabList(element('providers', HTMLElement), element('provider-panel', HTMLElement),
      explorerProviders, id => (id === 'compare' ? 'Compare' : PROVIDER_CATALOG[id].name),
      provider => this.vscode.postMessage({ type: 'analytics:selectProvider', provider }));
    this.viewTabs = new AnalyticsTabList(element('view-tabs', HTMLElement), this.view, implementedAnalyticsTabs,
      id => this.views.get(id).label, tab => this.vscode.postMessage({ type: 'analytics:selectTab', tab }));
    this.refresh.addEventListener('click', this.onRefreshClick);
    this.cancel.addEventListener('click', this.onCancelClick);
    window.addEventListener('message', this.onMessage);
    window.addEventListener('scroll', this.onScroll, { passive: true });
    this.vscode.postMessage({ type: 'analytics:ready' });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.store.sessionMetadata = {};
    this.view.replaceChildren();
    window.clearInterval(this.calendarTimer);
    window.clearTimeout(this.timer);
    this.timer = undefined;
    window.removeEventListener('message', this.onMessage);
    window.removeEventListener('scroll', this.onScroll);
    this.refresh.removeEventListener('click', this.onRefreshClick);
    this.cancel.removeEventListener('click', this.onCancelClick);
  }

  private receive(message: AnalyticsExtensionToWebview): void {
    if (this.disposed) return;
    switch (message.type) {
      case 'analytics:init':
        this.snapshots.clear();
        for (const provider of DEFAULT_PROVIDER_ORDER) {
          const snapshot = message.snapshots[provider];
          if (snapshot) this.snapshots.set(provider, snapshot);
        }
        this.accounts = message.accountsByProvider;
        this.preferences = message.preferences;
        this.renderUtilities();
        if (isImplementedAnalyticsTab(message.activeTab)) this.activeTab = message.activeTab;
        this.navigate(message.activeProvider, message.activeAccountId);
        this.renderStatus();
        this.renderView();
        this.refresh.disabled = false;
        this.cancel.disabled = false;
        return;
      case 'analytics:navigate':
        if (isImplementedAnalyticsTab(message.tab)) {
          if (message.tab !== 'insights') this.views.get('insights').reset();
          if (message.tab !== 'sessions') this.store.sessionMetadata = {};
          this.activeTab = message.tab;
          this.saveState();
          this.renderView();
        }
        if (message.provider === 'compare' || isProvider(message.provider)) {
          this.navigate(message.provider, message.accountId ?? 'all');
        }
        return;
      case 'analytics:accounts':
        this.accounts[message.provider] = message.accounts;
        if (message.provider === this.activeProvider) this.navigate(message.provider, message.activeAccountId);
        return;
      case 'analytics:snapshot':
        if (message.provider === this.activeProvider) this.store.clearAdvicePreview();
        this.snapshots.set(message.provider, message.snapshot);
        this.updateProviderTabs();
        if (message.provider === this.activeProvider || this.activeProvider === 'compare') {
          this.renderStatus();
          this.queueView();
        }
        return;
      case 'analytics:progress':
        if (message.provider === this.activeProvider) this.renderProgress(message.progress);
        return;
      case 'analytics:quotaHistory':
        if (this.isActiveScope(message)) {
          this.quotaHistory = message.outcome;
          this.queueView();
        }
        return;
      case 'analytics:weeklyValue':
        if (this.isActiveScope(message)) {
          this.weeklyValue = message.outcome;
          this.queueView();
        }
        return;
      case 'analytics:feedback':
        this.status.textContent = message.message;
        return;
      case 'analytics:preferences':
        if (JSON.stringify(this.preferences.advice) !== JSON.stringify(message.preferences.advice)) this.store.clearAdvicePreview();
        this.preferences = message.preferences;
        this.renderUtilities();
        if (this.activeProvider !== 'compare' && !this.snapshots.has(this.activeProvider)) this.renderStatus();
        this.queueView();
        return;
      case 'analytics:inventory':
        this.store.setInventory(message.entries);
        if (this.activeTab === 'settings') this.queueView();
        return;
      case 'analytics:adviceState':
        this.store.setAdviceState(message.hasApiKey, message.feedback);
        if (this.activeTab === 'insights') this.queueView();
        return;
      case 'analytics:advicePreview':
        if (this.activeProvider !== 'compare') {
          this.store.setAdvicePreview({ ...message, provider: this.activeProvider });
        }
        if (this.activeTab === 'insights') this.queueView();
        return;
      case 'analytics:adviceResult':
        this.store.setAdviceResult(message);
        if (this.activeTab === 'insights') this.queueView();
        return;
      case 'analytics:comparisonWeek':
        if (this.activeProvider === 'compare') {
          this.views.compare.weekly.set(message.provider, message.outcome);
          this.queueView();
        }
        return;
      case 'analytics:compare':
        this.views.compare.weekly.clear();
        this.snapshots.clear();
        for (const snapshot of message.compare.providers) this.snapshots.set(snapshot.provider, snapshot);
        this.updateProviderTabs();
        if (this.activeProvider === 'compare') this.queueView();
        return;
      case 'analytics:exportPreview':
        if (message.requestId !== undefined && message.requestId !== this.store.exportRequestId) return;
        this.store.setExportPreview(message);
        if (this.activeTab === 'export') this.queueView();
        return;
      case 'analytics:importPreview':
        this.store.setImportPreview(message.preview);
        if (this.activeTab === 'export') this.queueView();
        return;
      case 'analytics:crossProjects':
        this.store.setCrossProjects(message.projects);
        if (this.activeProvider === 'compare' || this.activeTab === 'export' || this.activeTab === 'settings') this.queueView();
        return;
      case 'analytics:sessionMetadata':
        if (this.activeTab === 'sessions' && this.activeProvider === message.provider) {
          this.store.sessionMetadata = message.entries;
          this.renderView();
        }
        return;
      case 'analytics:milestones':
        this.store.setMilestoneEarnedDates(message.earnedDates);
        if (this.activeTab === 'milestones') this.queueView();
        return;
    }
  }

  private navigate(provider: ExplorerProvider, accountId: string): void {
    const changed = this.activeProvider !== provider;
    const changedScope = changed || this.activeAccountId !== accountId;
    this.activeProvider = provider;
    this.activeAccountId = provider === 'compare' ? 'all' : accountId;
    this.updateProviderTabs();
    this.saveState();
    this.renderAccounts();
    if (changed) {
      this.views.compare.weekly.clear();
      this.views.reset();
      this.renderStatus();
    }
    if (changedScope) {
      this.views.get('insights').reset();
      this.quotaHistory = undefined;
      this.weeklyValue = undefined;
      this.renderView();
    }
  }

  private updateProviderTabs(): void {
    const withData = [...this.snapshots.values()].filter(snap =>
      Boolean(snap.buckets && Object.keys(snap.buckets).length) ||
      Boolean(snap.quotaHistory?.series.some(s => s.length > 0)) ||
      Boolean(snap.activity && snap.activity.sessions > 0));
    const available: readonly ExplorerProvider[] = withData.length >= 2 || this.activeProvider === 'compare'
      ? explorerProviders
      : DEFAULT_PROVIDER_ORDER;
    this.providerTabs.activate(this.activeProvider, available);
  }

  private isActiveScope(scope: { provider: Provider; accountId: string }): boolean {
    return scope.provider === this.activeProvider && scope.accountId === this.activeAccountId;
  }

  private saveState(): void {
    this.vscode.setState({ provider: this.activeProvider, accountId: this.activeAccountId, tab: this.activeTab });
  }

  private renderUtilities(): void {
    const node = document.getElementById('analytics-utilities');
    const { timeZone, displayCurrency, autoRefreshExplorer } = this.preferences;
    if (node) node.textContent = [timeZone, displayCurrency, autoRefreshExplorer ? 'Auto-refresh on' : 'Auto-refresh off'].join(' · ');
  }

  private accountLabel(account: AccountSummary): string {
    const parts = [account.label];
    if (account.isActive) parts.push('Active login');
    const pools = account.provider === 'antigravity' ? ['gemini', 'claude-gpt'] as const : [undefined];
    const now = Date.now();
    for (const pool of pools) {
      const row = account.weeklyReadings?.find(sample => sample.pool === pool);
      const label = pool ? quotaPoolName(pool) + ' weekly' : 'Weekly';
      if (!row || row.observedAt > now) parts.push(label + ' unavailable');
      else if (row.resetsAt <= now || now - row.observedAt > 30 * 60_000) parts.push(label + ' stale');
      else parts.push(label + ' ' + Math.round(row.usedPercent) + '% used');
    }
    return parts.join(' · ');
  }

  private renderAccounts(): void {
    const provider = multiAccountProviders.find(candidate => candidate === this.activeProvider);
    const accounts = provider ? this.accounts[provider] : [];
    const entries = [{ accountId: 'all', label: 'All accounts' }, ...accounts.map(row => ({ accountId: row.accountId, label: this.accountLabel(row) }))];
    const show = accounts.length > 0;
    const fallbackFocus = () => this.providerTabs.button(this.activeProvider);
    if (!show && this.accountStrip.contains(document.activeElement)) fallbackFocus()?.focus();
    patch(this.accountStrip, show ? entries.map(({ accountId, label }) => {
      const button = keyed(document.createElement('button'), accountId);
      button.dataset.focusId = accountId;
      button.type = 'button';
      button.textContent = label + (accountId === this.activeAccountId ? ' · Viewing' : '');
      button.setAttribute('aria-pressed', String(accountId === this.activeAccountId));
      button.onclick = () => {
        if (provider) this.vscode.postMessage({ type: 'analytics:selectAccount', provider, accountId });
      };
      return button;
    }) : [], fallbackFocus);
    this.accountStrip.hidden = !show;
    this.accountScope.hidden = !show;
    this.accountScope.textContent = 'Usage totals cover all sessions recorded in this provider’s local logs.';
  }

  private renderStatus(): void {
    if (this.activeProvider === 'compare') {
      this.status.textContent = 'Side-by-side comparison · Separate provider scales';
      return;
    }
    this.status.textContent = this.snapshots.has(this.activeProvider) ? 'Local usage' :
      (this.preferences.autoRefreshExplorer ? 'Loading local usage…' : 'Select Refresh to index local usage.');
  }

  private renderProgress(progress: IndexingProgress): void {
    if (progress.state === 'complete') { this.renderStatus(); return; }
    if (progress.state === 'cancelled') {
      this.status.textContent = 'Indexing paused.';
      return;
    }
    const prefix = this.activeProvider !== 'compare' && this.snapshots.has(this.activeProvider) ? 'Indexed subtotal · ' : '';
    this.status.textContent = `${prefix}Indexing ${this.number.format(progress.filesCompleted)} of ` +
      `${this.number.format(progress.filesTotal)} files…`;
  }

  private queueView(): void {
    if (this.disposed || this.timer !== undefined) return;
    this.renderQueuedAt = performance.now();
    const flush = () => {
      if (this.disposed) return;
      const now = performance.now();
      const delay = Math.min(120 - (now - this.lastScroll), 500 - (now - this.renderQueuedAt));
      if (delay > 0) this.timer = window.setTimeout(flush, delay);
      else this.renderView();
    };
    flush();
  }

  private renderView(): void {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed) return;
    if (this.cachedFormat?.preferences !== this.preferences) {
      this.cachedFormat = { preferences: this.preferences, format: new UsageFormat(this.preferences) };
    }
    const { format } = this.cachedFormat;
    if (this.activeProvider === 'compare') {
      this.viewTabs.setVisible(false, () => this.providerTabs.button('compare')?.focus());
      this.view.removeAttribute('role');
      this.view.removeAttribute('aria-labelledby');
      this.view.removeAttribute('tabindex');
      patch(this.view, this.views.compare.render(this.snapshots, this.preferences, format, this.store.crossProjects, () => this.renderView()),
        () => this.providerTabs.button('compare'));
      return;
    }
    const snapshot = this.snapshots.get(this.activeProvider);
    const { timeZone } = this.preferences;
    const dataTabs = snapshot ? implementedAnalyticsTabs.filter(tab => tab !== 'settings' && this.views.get(tab).supports(snapshot)) : [];
    const available: ImplementedAnalyticsTab[] = snapshot
      ? [...dataTabs, 'settings']
      : (this.activeTab === 'settings' ? ['settings'] : []);
    const selected = this.activeTab === 'settings' ? 'settings'
      : (dataTabs.includes(this.activeTab) ? this.activeTab : dataTabs[0]);
    this.viewTabs.setVisible(Boolean(selected), () => this.providerTabs.button(this.activeProvider)?.focus());
    if (!selected) {
      this.view.removeAttribute('role');
      this.view.removeAttribute('aria-labelledby');
      this.view.removeAttribute('tabindex');
      patch(this.view, snapshot ? [providerOverview(snapshot, timeZone, format)] : []);
      return;
    }
    this.view.setAttribute('role', 'tabpanel');
    this.view.tabIndex = 0;
    this.viewTabs.activate(selected, available);
    const activeSnapshot: ProviderAnalyticsSnapshot = snapshot ?? {
      provider: this.activeProvider,
      capabilities: { tokens: false, costs: false, sessions: false, projects: false, content: false, branches: false, quotaHistory: false },
    };
    if (this.timeline?.snapshot !== activeSnapshot || this.timeline.timeZone !== timeZone ||
        !this.timeline.projection.includes(Date.now(), 'today')) {
      this.timeline = { snapshot: activeSnapshot, timeZone, projection: new AnalyticsTimeline(activeSnapshot.buckets ?? {}, { timeZone }) };
    }
    const { projection } = this.timeline;
    const content = this.views.get(selected).render(projection, format, () => this.renderView(), activeSnapshot, this.preferences);
    if (selected === 'sessions' && activeSnapshot.quotaHistory) content.push(providerOverview(activeSnapshot, timeZone, format));
    const period = selected === 'allTime' ? 'all' : selected;
    if ((period === 'today' || period === '7d' || period === '30d' || period === 'all') &&
        multiAccountProviders.some(provider => provider === this.activeProvider)) {
      if (period === 'today' && (this.activeProvider === 'codex' || this.activeProvider === 'claude')) {
        content.push(this.quotaEvidence.today(this.quotaHistory, this.activeProvider === 'claude'));
      }
      content.push(this.quotaEvidence.history(this.quotaHistory, this.activeAccountId, projection, period, format));
      if (this.activeTab === 'allTime' && this.preferences.showWeeklyEquivalentValue) {
        content.push(this.quotaEvidence.weekly(this.weeklyValue, projection, format));
      }
    }
    patch(this.view, content, () => this.viewTabs.button(selected));
  }
}
