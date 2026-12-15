import { DEFAULT_PROVIDER_ORDER, normalizeProviderOrder, type Provider } from '../shared/providers.js';
import { quotaRefreshKey, type QuotaPercentMode, type QuotaRefreshTarget } from '../shared/quotas.js';
import type {
  ContextTitleProvider,
  DashboardQuota,
  ExtensionToWebview,
  QuotaOptIns,
  SavedQuotasUpdate,
  SidebarTab,
} from '../shared/rpc.js';
import { AccountPanel } from './accounts.js';
import { ActivityViewController } from './activity.js';
import { element, feedbackText, type PostMessage } from './dom.js';
import { QuotaCardRegistry } from './quota-cards/registry.js';
import type { QuotaFor, QuotaProviderId } from './quota-cards/types.js';
import { RelayPanel } from './relay.js';
import { DashboardState } from './state.js';

interface VsCodeWebviewApi {
  postMessage: PostMessage;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeWebviewApi;

const quotaProviders = ['codex', 'claude', 'copilot', 'antigravity'] as const;

/**
 * OOP sidebar dashboard controller coordinating Quotas, Accounts, Live/Alerts,
 * Relay, provider ordering, toolbar controls, and extension-host RPC routing.
 */
export class DashboardController {
  readonly #postMessage: PostMessage;
  readonly #state: DashboardState;
  readonly #tabs = (['quotas', 'live', 'alerts', 'relay'] as const).map(tab => ({
    tab, button: element(`tab-${tab}`, HTMLButtonElement), panel: element(tab, HTMLElement),
  }));
  readonly #openAccounts = element('open-accounts', HTMLButtonElement);
  readonly #codexOptIn = element('codex-opt-in', HTMLElement);
  readonly #claudeOptIn = element('claude-opt-in', HTMLElement);
  readonly #refresh = element('refresh', HTMLButtonElement);
  readonly #relayTab = element('tab-relay', HTMLButtonElement);
  readonly #relayCount = element('relay-count', HTMLElement);
  readonly #refreshFeedback = element('refresh-feedback', HTMLElement);
  readonly #cardRefreshFeedback = element('quota-card-refresh-feedback', HTMLElement);
  readonly #pendingCardRefreshes = new Set<string>();
  readonly #togglePercentMode = element('toggle-percent-mode', HTMLButtonElement);
  readonly #toggleReorderProviders = element('toggle-reorder-providers', HTMLButtonElement);
  readonly #quotaCards = element('quota-cards', HTMLElement);
  readonly #quotaDisplayFeedback = element('quota-display-feedback', HTMLElement);
  readonly #maskEmails = element('mask-emails', HTMLButtonElement);
  readonly #privacyFeedback = element('privacy-feedback', HTMLElement);
  readonly #settingsFeedback = element('settings-feedback', HTMLElement);
  readonly #diagnosticsFeedback = element('diagnostics-feedback', HTMLElement);
  readonly #quotaUpdated = element('quota-updated', HTMLTimeElement);
  readonly #copySummary = element('copy-summary', HTMLButtonElement);
  readonly #summaryFeedback = element('summary-feedback', HTMLElement);
  readonly #openAnalytics = element('open-analytics', HTMLButtonElement);
  readonly #providerContainers: Record<QuotaProviderId, { section: HTMLElement; cards: HTMLElement }> = {
    codex: { section: element('codex-quota', HTMLElement), cards: element('codex-cards', HTMLElement) },
    claude: { section: element('claude-quota', HTMLElement), cards: element('claude-cards', HTMLElement) },
    copilot: { section: element('copilot-quota', HTMLElement), cards: element('copilot-cards', HTMLElement) },
    antigravity: { section: element('antigravity-quota', HTMLElement), cards: element('antigravity-cards', HTMLElement) },
  };
  readonly #providerSections: Map<Provider, HTMLElement>;
  readonly #profileSnapshots = new Map<QuotaProviderId, DashboardQuota>();
  readonly #contextTitles = new Map<ContextTitleProvider, Record<string, string>>();
  readonly #accountPanel: AccountPanel;
  readonly #relayPanel: RelayPanel;
  readonly #activity: ActivityViewController;
  readonly #cardRegistry: QuotaCardRegistry;

  #providerOrder: Provider[] = [...DEFAULT_PROVIDER_ORDER];
  #savedQuotaCards: SavedQuotasUpdate['cards'] = [];
  #quotaOptIns: QuotaOptIns | undefined;
  #analyticsEnabled = false;
  #percentMode: QuotaPercentMode = 'used';
  readonly #onMessage = ({ data: message }: MessageEvent<ExtensionToWebview>) => this.#receive(message);
  readonly #onToggle = (event: Event) => {
    const details = event.target;
    if (details instanceof HTMLDetailsElement && details.isConnected && details.dataset.disclosure) {
      this.#state.setOpen(details.dataset.disclosure, details.open);
    }
  };

  constructor(vscodeApi: VsCodeWebviewApi) {
    this.#postMessage = message => vscodeApi.postMessage(message);
    this.#state = new DashboardState(vscodeApi.getState(), next => vscodeApi.setState(next));
    this.#providerSections = new Map<Provider, HTMLElement>(
      DEFAULT_PROVIDER_ORDER.map(provider => {
        const section = this.#quotaCards.querySelector<HTMLElement>(`[data-provider-section="${provider}"]`);
        if (!section) throw new Error(`Missing provider section ${provider}`);
        return [provider, section];
      }),
    );

    this.#accountPanel = new AccountPanel(this.#postMessage, (card, label) => this.#cardRegistry.renderAccountPreview(card, label));
    this.#relayPanel = new RelayPanel(this.#postMessage, () => {
      this.#selectTab('quotas');
      this.#accountPanel.open();
    }, () => this.#activity.refreshRelayActions());
    this.#activity = new ActivityViewController(this.#postMessage, this.#state,
      (jobId, provider, sessionKey) => this.#relayPanel.liveActions(jobId, provider, sessionKey));
    this.#cardRegistry = new QuotaCardRegistry({
      state: this.#state,
      postMessage: this.#postMessage,
      percentMode: () => this.#percentMode,
      optIns: () => this.#quotaOptIns,
      analyticsEnabled: () => this.#analyticsEnabled,
      contextTitles: provider => this.#contextTitles.get(provider),
      wireRefresh: (button, target) => this.#wireCardRefresh(button, target),
      wireAccountAction: (button, request) => this.#accountPanel.wireAction(button, request),
    });

    this.#bindControls();
    this.#applyProviderOrder(this.#providerOrder);
  }

  initialize(): void {
    this.#renderProviderCards('codex');
    this.#renderProviderCards('claude');
    this.#selectTab(this.#state.tab, { initial: true });
  }

  dispose(): void {
    window.removeEventListener('message', this.#onMessage);
    document.removeEventListener('toggle', this.#onToggle, true);
    this.#activity.dispose();
    this.#relayPanel.dispose();
  }

  #bindControls(): void {
    element('codex-grant-settings', HTMLButtonElement).addEventListener('click', () => {
      this.#postMessage({ type: 'ui:openSettings', query: 'agentDeck.codex.fetchResetGrants' });
    });
    element('claude-usage-settings', HTMLButtonElement).addEventListener('click', () => {
      this.#postMessage({ type: 'ui:openSettings', query: 'agentDeck.claudeCode.fetchUsageLimits' });
    });
    this.#toggleReorderProviders.addEventListener('click', () => {
      const reordering = this.#quotaCards.classList.toggle('is-reordering');
      this.#toggleReorderProviders.setAttribute('aria-pressed', String(reordering));
    });
    for (const button of this.#quotaCards.querySelectorAll<HTMLButtonElement>('[data-move-provider]')) {
      button.addEventListener('click', () => {
        const provider = button.dataset.moveProvider as Provider | undefined;
        const direction = button.dataset.direction === '-1' ? -1 : 1;
        if (provider) this.#moveProvider(provider, direction);
      });
    }
    this.#togglePercentMode.addEventListener('click', () => {
      if (this.#togglePercentMode.disabled || this.#togglePercentMode.hasAttribute('aria-busy')) return;
      this.#quotaDisplayFeedback.textContent = '';
      this.#togglePercentMode.setAttribute('aria-busy', 'true');
      this.#postMessage({ type: 'ui:togglePercentMode' });
    });
    this.#maskEmails.addEventListener('click', () => {
      if (this.#maskEmails.disabled || this.#maskEmails.hasAttribute('aria-busy')) return;
      this.#privacyFeedback.textContent = '';
      this.#maskEmails.setAttribute('aria-busy', 'true');
      this.#postMessage({ type: 'ui:toggleMaskEmails' });
    });
    element('open-settings', HTMLButtonElement).addEventListener('click', () => {
      this.#settingsFeedback.textContent = '';
      this.#postMessage({ type: 'ui:openSettings' });
    });
    this.#copySummary.addEventListener('click', () => {
      if (this.#copySummary.hasAttribute('aria-busy')) return;
      this.#summaryFeedback.textContent = '';
      this.#copySummary.setAttribute('aria-busy', 'true');
      this.#postMessage({ type: 'ui:copySummary' });
    });
    element('open-diagnostics', HTMLButtonElement).addEventListener('click', () => {
      this.#diagnosticsFeedback.textContent = '';
      this.#postMessage({ type: 'ui:showDiagnostics' });
    });
    this.#openAnalytics.onclick = () => this.#postMessage({ type: 'ui:openAnalytics' });
    this.#refresh.addEventListener('click', () => this.#requestQuotaRefresh());

    for (const [index, { tab, button }] of this.#tabs.entries()) {
      button.addEventListener('click', () => this.#selectTab(tab));
      button.addEventListener('keydown', event => {
        const target = {
          ArrowLeft: (index + this.#tabs.length - 1) % this.#tabs.length,
          ArrowRight: (index + 1) % this.#tabs.length,
          Home: 0,
          End: this.#tabs.length - 1,
        }[event.key];
        const next = target === undefined ? undefined : this.#tabs[target];
        if (!next) return;
        event.preventDefault();
        this.#selectTab(next.tab, { focus: true });
      });
    }
    element('alert-strip-summary', HTMLButtonElement).addEventListener('click', () => this.#selectTab('alerts', { focus: true }));

    window.addEventListener('message', this.#onMessage);
    document.addEventListener('toggle', this.#onToggle, true);
  }

  #applyProviderOrder(order: readonly Provider[]): void {
    this.#providerOrder = normalizeProviderOrder(order);
    const visible = this.#providerOrder.filter(provider => !this.#providerSections.get(provider)?.hidden);
    for (const [index, provider] of this.#providerOrder.entries()) {
      const section = this.#providerSections.get(provider);
      if (!section) continue;
      section.style.order = String(index);
      const up = section.querySelector<HTMLButtonElement>('[data-direction="-1"]');
      const down = section.querySelector<HTMLButtonElement>('[data-direction="1"]');
      const visibleIndex = visible.indexOf(provider);
      if (up) up.disabled = visibleIndex <= 0;
      if (down) down.disabled = visibleIndex === -1 || visibleIndex >= visible.length - 1;
    }
  }

  #moveProvider(provider: Provider, direction: -1 | 1): void {
    const visible = this.#providerOrder.filter(candidate => !this.#providerSections.get(candidate)?.hidden);
    const visibleIndex = visible.indexOf(provider);
    const target = visible[visibleIndex + direction];
    if (!target) return;
    const from = this.#providerOrder.indexOf(provider);
    const to = this.#providerOrder.indexOf(target);
    if (from === -1 || to === -1) return;
    const next = [...this.#providerOrder];
    const neighbor = next[to];
    if (!neighbor) return;
    next[from] = neighbor;
    next[to] = provider;
    this.#applyProviderOrder(next);
    this.#quotaDisplayFeedback.textContent = '';
    this.#postMessage({ type: 'ui:setProviderOrder', order: next });
  }

  #selectTab(selected: SidebarTab, { focus = false, initial = false } = {}): void {
    for (const { tab, button, panel } of this.#tabs) {
      const active = tab === selected;
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
      panel.hidden = !active;
      if (active && focus) button.focus();
    }
    this.#state.selectTab(selected);
    this.#postMessage({ type: initial ? 'ready' : 'tab:select', tab: selected });
  }

  #wireCardRefresh(button: HTMLButtonElement, target: QuotaRefreshTarget): void {
    const key = quotaRefreshKey(target);
    button.dataset.quotaRefresh = key;
    button.dataset.focusId = `refresh:${key}`;
    if (this.#pendingCardRefreshes.has(key)) button.setAttribute('aria-busy', 'true');
    button.onclick = event => {
      const control = event.currentTarget;
      if (!(control instanceof HTMLButtonElement) || this.#pendingCardRefreshes.has(key)) return;
      this.#pendingCardRefreshes.add(key);
      control.setAttribute('aria-busy', 'true');
      this.#cardRefreshFeedback.textContent = '';
      this.#postMessage({ type: 'quotas:refresh', ...target });
    };
  }

  #setQuotaSectionHidden(section: HTMLElement, hidden: boolean): void {
    if (hidden && section.contains(document.activeElement)) this.#openAccounts.focus();
    if (section.hidden === hidden) return;
    section.hidden = hidden;
    this.#applyProviderOrder(this.#providerOrder);
  }

  #cardToggle(provider: QuotaProviderId, cardKey: string): HTMLButtonElement | undefined {
    return [...this.#providerContainers[provider].cards.querySelectorAll<HTMLButtonElement>('.quota-card-toggle')]
      .find(button => button.dataset.focusId === `quota:${cardKey}`);
  }

  #renderProviderCards<P extends QuotaProviderId>(provider: P): void {
    const { section, cards } = this.#providerContainers[provider];
    const profile = this.#profileSnapshots.get(provider) as QuotaFor<P> | undefined;
    const hasSaved = this.#savedQuotaCards.some(card => card.provider === provider);
    const disabled = profile !== undefined && profile.status !== 'available' && profile.disabled === true;
    const hidden = disabled || ((provider === 'copilot' || provider === 'antigravity') && !profile && !hasSaved);
    this.#setQuotaSectionHidden(section, hidden);
    if (section.hidden) return;
    this.#cardRegistry.renderProvider(provider, cards, this.#savedQuotaCards, profile, id => {
      const prefix = ['switch:', 'refresh:', 'analytics:'].find(candidate => id.startsWith(candidate));
      if (prefix) {
        const cardKey = id.slice(prefix.length);
        return this.#cardToggle(provider, cardKey) ?? this.#refresh;
      }
      return this.#refresh;
    });
  }

  #renderAllProviders(): void {
    for (const provider of quotaProviders) this.#renderProviderCards(provider);
  }

  #updateContextTitles(provider: ContextTitleProvider, titles?: Record<string, string>): void {
    if (JSON.stringify(titles) === JSON.stringify(this.#contextTitles.get(provider))) return;
    if (titles) this.#contextTitles.set(provider, titles);
    else this.#contextTitles.delete(provider);
    if (this.#profileSnapshots.has(provider)) this.#renderProviderCards(provider);
  }

  #quotaRecoveryButton(label: string, type: 'ui:showDiagnostics' | 'ui:openHookSetup', scope: string): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'dashboard-button';
    button.dataset.focusId = `${type}:${scope}`;
    button.textContent = label;
    button.onclick = () => this.#postMessage({ type });
    return button;
  }

  #requestQuotaRefresh(): void {
    if (this.#refresh.disabled) return;
    this.#refresh.disabled = true;
    this.#refreshFeedback.textContent = '';
    this.#postMessage({ type: 'quotas:refresh' });
  }

  #receive(message: ExtensionToWebview): void {
    switch (message?.type) {
      case 'ui:analyticsEnabled':
        this.#analyticsEnabled = message.enabled;
        if (!this.#analyticsEnabled && document.activeElement === this.#openAnalytics) this.#refresh.focus();
        this.#openAnalytics.hidden = !this.#analyticsEnabled;
        this.#renderAllProviders();
        break;
      case 'accounts:busy':
      case 'accounts:details':
      case 'accounts:readRejected':
      case 'accounts:changed':
      case 'accounts:policySaved':
        this.#accountPanel.handle(message);
        break;
      case 'quotas:profile':
        this.#profileSnapshots.set(message.snapshot.provider, message.snapshot);
        this.#renderProviderCards(message.snapshot.provider);
        break;
      case 'quotas:optIns':
        this.#quotaOptIns = message;
        this.#setQuotaSectionHidden(this.#codexOptIn, message.codexResetGrants);
        this.#setQuotaSectionHidden(this.#claudeOptIn, message.claudeUsageLimits);
        this.#renderProviderCards('codex');
        this.#renderProviderCards('claude');
        this.#accountPanel.updateQuotaCards(this.#savedQuotaCards);
        break;
      case 'quotas:display':
        this.#togglePercentMode.textContent = message.percentMode === 'used' ? 'Show left instead' : 'Show used instead';
        this.#togglePercentMode.disabled = false;
        if (message.percentMode === this.#percentMode) break;
        this.#percentMode = message.percentMode;
        this.#renderAllProviders();
        this.#accountPanel.updateQuotaCards(this.#savedQuotaCards);
        break;
      case 'ui:percentModeSaved':
        this.#togglePercentMode.removeAttribute('aria-busy');
        break;
      case 'ui:providerOrder':
        this.#applyProviderOrder(message.order);
        break;
      case 'quotas:update':
        this.#savedQuotaCards = message.cards;
        this.#renderProviderCards('codex');
        this.#renderProviderCards('claude');
        this.#renderProviderCards('antigravity');
        this.#accountPanel.updateQuotaCards(this.#savedQuotaCards);
        if (message.targeted || !message.updatedAt) break;
        this.#accountPanel.refreshFinished(this.#refresh.disabled);
        this.#refresh.disabled = false;
        this.#refreshFeedback.textContent = '';
        this.#quotaUpdated.dateTime = message.updatedAt;
        this.#quotaUpdated.textContent = `Updated ${new Date(message.updatedAt).toLocaleString()}`;
        this.#quotaUpdated.hidden = false;
        break;
      case 'quotas:refreshResult': {
        const key = quotaRefreshKey(message.target);
        if (!this.#pendingCardRefreshes.delete(key)) break;
        const button = document.querySelector<HTMLButtonElement>(`[data-quota-refresh="${key}"]`);
        button?.removeAttribute('aria-busy');
        if (message.error) {
          const detail = feedbackText({ message: message.error, ...(message.code && { code: message.code }) });
          this.#cardRefreshFeedback.replaceChildren(detail, ' ',
            this.#quotaRecoveryButton('Diagnostics', 'ui:showDiagnostics', 'quota-refresh'));
        }
        break;
      }
      case 'quotas:contextTitles':
        this.#updateContextTitles(message.provider, message.titles);
        break;
      case 'ui:maskEmails':
        this.#maskEmails.setAttribute('aria-pressed', String(message.enabled));
        this.#maskEmails.disabled = false;
        break;
      case 'ui:maskEmailsSaved':
        this.#maskEmails.removeAttribute('aria-busy');
        break;
      case 'live:clearTitles':
        for (const provider of this.#contextTitles.keys()) this.#updateContextTitles(provider);
        this.#activity.handle(message);
        break;
      case 'live:update':
      case 'quotas:hookStatus':
      case 'alerts:update':
      case 'alerts:strip':
      case 'alerts:settingsResult':
      case 'alerts:quiet':
      case 'alerts:snoozeSaved':
        this.#activity.handle(message);
        break;
      case 'relay:update':
      case 'relay:healthUpdate':
      case 'relay:cancelResult':
      case 'relay:recoverResult':
      case 'relay:reviewResult':
      case 'relay:applyResult':
      case 'relay:abandonResult':
      case 'relay:logsResult':
        this.#relayPanel.handle(message);
        break;
      case 'relay:runningCount':
        this.#relayCount.hidden = message.count === 0;
        this.#relayCount.textContent = String(message.count);
        if (message.count) this.#relayTab.setAttribute('aria-label', `Relay, ${message.count} running ${message.count === 1 ? 'job' : 'jobs'}`);
        else this.#relayTab.removeAttribute('aria-label');
        break;
      case 'ui:feedback':
        this.#handleFeedback(message);
        break;
    }
  }

  #handleFeedback(message: Extract<ExtensionToWebview, { type: 'ui:feedback' }>): void {
    switch (message.scope) {
      case 'quotaDisplay':
        this.#togglePercentMode.removeAttribute('aria-busy');
        this.#quotaDisplayFeedback.textContent = feedbackText(message);
        break;
      case 'summary':
        this.#copySummary.removeAttribute('aria-busy');
        this.#summaryFeedback.textContent = feedbackText(message);
        break;
      case 'privacy':
        this.#maskEmails.removeAttribute('aria-busy');
        this.#privacyFeedback.textContent = feedbackText(message);
        break;
      case 'settings':
        this.#settingsFeedback.textContent = feedbackText(message);
        break;
      case 'diagnostics':
        this.#diagnosticsFeedback.textContent = feedbackText(message);
        break;
      case 'hookSetup':
        this.#activity.handle({ ...message, scope: message.scope });
        break;
      case 'quotas':
      case 'copilot': {
        const feedback = feedbackText(message);
        if (message.scope === 'quotas') {
          this.#accountPanel.refreshFinished(this.#refresh.disabled);
          this.#refresh.disabled = false;
        }
        this.#refreshFeedback.textContent = feedback;
        break;
      }
      case 'accounts':
        this.#accountPanel.handle({ ...message, scope: message.scope });
        break;
      case 'live':
      case 'live:dismissSession':
      case 'alerts':
      case 'alerts:snooze':
        this.#activity.handle({ ...message, scope: message.scope });
        break;
    }
  }
}

if (typeof acquireVsCodeApi === 'function') {
  const dashboardController = new DashboardController(acquireVsCodeApi());
  window.addEventListener('pagehide', event => {
    if (!event.persisted) dashboardController.dispose();
  });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => dashboardController.initialize(), { once: true });
  } else {
    dashboardController.initialize();
  }
}
