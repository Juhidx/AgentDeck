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
import { createActivityPanel } from './activity.js';
import { element, feedbackText, type PostMessage } from './dom.js';
import { QuotaCardRegistry } from './quota-cards/registry.js';
import type { QuotaFor, QuotaProviderId } from './quota-cards/types.js';
import { RelayPanel } from './relay.js';
import { DashboardState } from './state.js';

declare function acquireVsCodeApi(): {
  postMessage: PostMessage;
  getState(): unknown;
  setState(state: unknown): void;
};

const quotaProviders = ['codex', 'claude', 'copilot', 'antigravity'] as const;

const vscode = acquireVsCodeApi();
const state = new DashboardState(vscode.getState(), next => vscode.setState(next));
const postMessage: PostMessage = message => vscode.postMessage(message);

const tabs = (['quotas', 'live', 'alerts', 'relay'] as const).map(tab => ({
  tab, button: element(`tab-${tab}`, HTMLButtonElement), panel: element(tab, HTMLElement),
}));
const openAccounts = element('open-accounts', HTMLButtonElement);
const codexOptIn = element('codex-opt-in', HTMLElement);
const claudeOptIn = element('claude-opt-in', HTMLElement);
element('codex-grant-settings', HTMLButtonElement).addEventListener('click', () => {
  postMessage({ type: 'ui:openSettings', query: 'agentDeck.codex.fetchResetGrants' });
});
element('claude-usage-settings', HTMLButtonElement).addEventListener('click', () => {
  postMessage({ type: 'ui:openSettings', query: 'agentDeck.claudeCode.fetchUsageLimits' });
});

const refresh = element('refresh', HTMLButtonElement);
const relayTab = element('tab-relay', HTMLButtonElement);
const relayCount = element('relay-count', HTMLElement);
const refreshFeedback = element('refresh-feedback', HTMLElement);
const cardRefreshFeedback = element('quota-card-refresh-feedback', HTMLElement);
const pendingCardRefreshes = new Set<string>();
const togglePercentMode = element('toggle-percent-mode', HTMLButtonElement);
const toggleReorderProviders = element('toggle-reorder-providers', HTMLButtonElement);
const quotaCards = element('quota-cards', HTMLElement);
const quotaDisplayFeedback = element('quota-display-feedback', HTMLElement);

const providerContainers: Record<QuotaProviderId, { section: HTMLElement; cards: HTMLElement }> = {
  codex: { section: element('codex-quota', HTMLElement), cards: element('codex-cards', HTMLElement) },
  claude: { section: element('claude-quota', HTMLElement), cards: element('claude-cards', HTMLElement) },
  copilot: { section: element('copilot-quota', HTMLElement), cards: element('copilot-cards', HTMLElement) },
  antigravity: { section: element('antigravity-quota', HTMLElement), cards: element('antigravity-cards', HTMLElement) },
};

let providerOrder: Provider[] = [...DEFAULT_PROVIDER_ORDER];
const providerSections = new Map<Provider, HTMLElement>(
  DEFAULT_PROVIDER_ORDER.map(provider => {
    const section = quotaCards.querySelector<HTMLElement>(`[data-provider-section="${provider}"]`);
    if (!section) throw new Error(`Missing provider section ${provider}`);
    return [provider, section];
  }),
);

function applyProviderOrder(order: readonly Provider[]) {
  providerOrder = normalizeProviderOrder(order);
  const visible = providerOrder.filter(provider => !providerSections.get(provider)?.hidden);
  for (const [index, provider] of providerOrder.entries()) {
    const section = providerSections.get(provider);
    if (!section) continue;
    section.style.order = String(index);
    const up = section.querySelector<HTMLButtonElement>('[data-direction="-1"]');
    const down = section.querySelector<HTMLButtonElement>('[data-direction="1"]');
    const visibleIndex = visible.indexOf(provider);
    if (up) up.disabled = visibleIndex <= 0;
    if (down) down.disabled = visibleIndex === -1 || visibleIndex >= visible.length - 1;
  }
}

function moveProvider(provider: Provider, direction: -1 | 1) {
  const visible = providerOrder.filter(candidate => !providerSections.get(candidate)?.hidden);
  const visibleIndex = visible.indexOf(provider);
  const target = visible[visibleIndex + direction];
  if (!target) return;
  const from = providerOrder.indexOf(provider);
  const to = providerOrder.indexOf(target);
  if (from === -1 || to === -1) return;
  const next = [...providerOrder];
  const neighbor = next[to];
  if (!neighbor) return;
  next[from] = neighbor;
  next[to] = provider;
  applyProviderOrder(next);
  quotaDisplayFeedback.textContent = '';
  postMessage({ type: 'ui:setProviderOrder', order: next });
}

toggleReorderProviders.addEventListener('click', () => {
  const reordering = quotaCards.classList.toggle('is-reordering');
  toggleReorderProviders.setAttribute('aria-pressed', String(reordering));
});
for (const button of quotaCards.querySelectorAll<HTMLButtonElement>('[data-move-provider]')) {
  button.addEventListener('click', () => {
    const provider = button.dataset.moveProvider as Provider | undefined;
    const direction = button.dataset.direction === '-1' ? -1 : 1;
    if (provider) moveProvider(provider, direction);
  });
}
applyProviderOrder(providerOrder);

togglePercentMode.addEventListener('click', () => {
  if (togglePercentMode.disabled || togglePercentMode.hasAttribute('aria-busy')) return;
  quotaDisplayFeedback.textContent = '';
  togglePercentMode.setAttribute('aria-busy', 'true');
  postMessage({ type: 'ui:togglePercentMode' });
});

const maskEmails = element('mask-emails', HTMLButtonElement);
const privacyFeedback = element('privacy-feedback', HTMLElement);
maskEmails.addEventListener('click', () => {
  if (maskEmails.disabled || maskEmails.hasAttribute('aria-busy')) return;
  privacyFeedback.textContent = '';
  maskEmails.setAttribute('aria-busy', 'true');
  postMessage({ type: 'ui:toggleMaskEmails' });
});

const settingsFeedback = element('settings-feedback', HTMLElement);
element('open-settings', HTMLButtonElement).addEventListener('click', () => {
  settingsFeedback.textContent = '';
  postMessage({ type: 'ui:openSettings' });
});

const diagnosticsFeedback = element('diagnostics-feedback', HTMLElement);
const quotaUpdated = element('quota-updated', HTMLTimeElement);
const copySummary = element('copy-summary', HTMLButtonElement);
const summaryFeedback = element('summary-feedback', HTMLElement);
copySummary.addEventListener('click', () => {
  if (copySummary.hasAttribute('aria-busy')) return;
  summaryFeedback.textContent = '';
  copySummary.setAttribute('aria-busy', 'true');
  postMessage({ type: 'ui:copySummary' });
});
element('open-diagnostics', HTMLButtonElement).addEventListener('click', () => {
  diagnosticsFeedback.textContent = '';
  postMessage({ type: 'ui:showDiagnostics' });
});

const profileSnapshots = new Map<QuotaProviderId, DashboardQuota>();
let savedQuotaCards: SavedQuotasUpdate['cards'] = [];
let quotaOptIns: QuotaOptIns | undefined;
let analyticsEnabled = false;
const openAnalytics = element('open-analytics', HTMLButtonElement);
openAnalytics.onclick = () => postMessage({ type: 'ui:openAnalytics' });
let percentMode: QuotaPercentMode = 'used';
const contextTitles = new Map<ContextTitleProvider, Record<string, string>>();

const accountPanel = new AccountPanel(postMessage, (card, label) => cardRegistry.renderAccountPreview(card, label));
const relayPanel = new RelayPanel(postMessage, () => {
  selectTab('quotas');
  accountPanel.open();
}, () => dashboardActivity.refreshRelayActions());
const dashboardActivity = createActivityPanel(postMessage, state,
  (jobId, provider, sessionKey) => relayPanel.liveActions(jobId, provider, sessionKey));

const cardRegistry = new QuotaCardRegistry({
  state,
  postMessage,
  percentMode: () => percentMode,
  optIns: () => quotaOptIns,
  analyticsEnabled: () => analyticsEnabled,
  contextTitles: provider => contextTitles.get(provider),
  wireRefresh: wireCardRefresh,
  wireAccountAction: (button, request) => accountPanel.wireAction(button, request),
});

function selectTab(selected: SidebarTab, { focus = false, initial = false } = {}) {
  for (const { tab, button, panel } of tabs) {
    const active = tab === selected;
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
    panel.hidden = !active;
    if (active && focus) button.focus();
  }
  state.selectTab(selected);
  postMessage({ type: initial ? 'ready' : 'tab:select', tab: selected });
}

for (const [index, { tab, button }] of tabs.entries()) {
  button.addEventListener('click', () => selectTab(tab));
  button.addEventListener('keydown', event => {
    const target = {
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    const next = target === undefined ? undefined : tabs[target];
    if (!next) return;
    event.preventDefault();
    selectTab(next.tab, { focus: true });
  });
}
element('alert-strip-summary', HTMLButtonElement).addEventListener('click', () => selectTab('alerts', { focus: true }));

function wireCardRefresh(button: HTMLButtonElement, target: QuotaRefreshTarget): void {
  const key = quotaRefreshKey(target);
  button.dataset.quotaRefresh = key;
  button.dataset.focusId = `refresh:${key}`;
  if (pendingCardRefreshes.has(key)) button.setAttribute('aria-busy', 'true');
  button.onclick = event => {
    const control = event.currentTarget;
    if (!(control instanceof HTMLButtonElement) || pendingCardRefreshes.has(key)) return;
    pendingCardRefreshes.add(key);
    control.setAttribute('aria-busy', 'true');
    cardRefreshFeedback.textContent = '';
    postMessage({ type: 'quotas:refresh', ...target });
  };
}

function setQuotaSectionHidden(section: HTMLElement, hidden: boolean): void {
  if (hidden && section.contains(document.activeElement)) openAccounts.focus();
  if (section.hidden === hidden) return;
  section.hidden = hidden;
  applyProviderOrder(providerOrder);
}

function cardToggle(provider: QuotaProviderId, cardKey: string): HTMLButtonElement | undefined {
  return [...providerContainers[provider].cards.querySelectorAll<HTMLButtonElement>('.quota-card-toggle')]
    .find(button => button.dataset.focusId === `quota:${cardKey}`);
}

function renderProviderCards<P extends QuotaProviderId>(provider: P): void {
  const { section, cards } = providerContainers[provider];
  const profile = profileSnapshots.get(provider) as QuotaFor<P> | undefined;
  const hasSaved = savedQuotaCards.some(card => card.provider === provider);
  const disabled = profile !== undefined && profile.status !== 'available' && profile.disabled === true;
  const hidden = disabled || ((provider === 'copilot' || provider === 'antigravity') && !profile && !hasSaved);
  setQuotaSectionHidden(section, hidden);
  if (section.hidden) return;
  cardRegistry.renderProvider(provider, cards, savedQuotaCards, profile, id => {
    const prefix = ['switch:', 'refresh:', 'analytics:'].find(candidate => id.startsWith(candidate));
    if (prefix) {
      const cardKey = id.slice(prefix.length);
      return cardToggle(provider, cardKey) ?? refresh;
    }
    return refresh;
  });
}

function renderAllProviders(): void {
  for (const provider of quotaProviders) renderProviderCards(provider);
}

function updateContextTitles(provider: ContextTitleProvider, titles?: Record<string, string>) {
  if (JSON.stringify(titles) === JSON.stringify(contextTitles.get(provider))) return;
  if (titles) contextTitles.set(provider, titles);
  else contextTitles.delete(provider);
  if (profileSnapshots.has(provider)) renderProviderCards(provider);
}

function quotaRecoveryButton(label: string, type: 'ui:showDiagnostics' | 'ui:openHookSetup', scope: string) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'dashboard-button';
  button.dataset.focusId = `${type}:${scope}`;
  button.textContent = label;
  button.onclick = () => postMessage({ type });
  return button;
}

window.addEventListener('message', ({ data: message }: MessageEvent<ExtensionToWebview>) => {
  switch (message?.type) {
    case 'ui:analyticsEnabled':
      analyticsEnabled = message.enabled;
      if (!analyticsEnabled && document.activeElement === openAnalytics) element('refresh', HTMLButtonElement).focus();
      openAnalytics.hidden = !analyticsEnabled;
      renderAllProviders();
      break;
    case 'accounts:busy':
    case 'accounts:details':
    case 'accounts:readRejected':
    case 'accounts:changed':
    case 'accounts:policySaved':
      accountPanel.handle(message);
      break;
    case 'quotas:profile':
      profileSnapshots.set(message.snapshot.provider, message.snapshot);
      renderProviderCards(message.snapshot.provider);
      break;
    case 'quotas:optIns':
      quotaOptIns = message;
      setQuotaSectionHidden(codexOptIn, message.codexResetGrants);
      setQuotaSectionHidden(claudeOptIn, message.claudeUsageLimits);
      renderProviderCards('codex');
      renderProviderCards('claude');
      accountPanel.updateQuotaCards(savedQuotaCards);
      break;
    case 'quotas:display':
      togglePercentMode.textContent = message.percentMode === 'used' ? 'Show left instead' : 'Show used instead';
      togglePercentMode.disabled = false;
      if (message.percentMode === percentMode) break;
      percentMode = message.percentMode;
      renderAllProviders();
      accountPanel.updateQuotaCards(savedQuotaCards);
      break;
    case 'ui:percentModeSaved':
      togglePercentMode.removeAttribute('aria-busy');
      break;
    case 'ui:providerOrder':
      applyProviderOrder(message.order);
      break;
    case 'quotas:update':
      savedQuotaCards = message.cards;
      renderProviderCards('codex');
      renderProviderCards('claude');
      renderProviderCards('antigravity');
      accountPanel.updateQuotaCards(savedQuotaCards);
      if (message.targeted || !message.updatedAt) break;
      accountPanel.refreshFinished(refresh.disabled);
      refresh.disabled = false;
      refreshFeedback.textContent = '';
      quotaUpdated.dateTime = message.updatedAt;
      quotaUpdated.textContent = `Updated ${new Date(message.updatedAt).toLocaleString()}`;
      quotaUpdated.hidden = false;
      break;
    case 'quotas:refreshResult': {
      const key = quotaRefreshKey(message.target);
      if (!pendingCardRefreshes.delete(key)) break;
      const button = document.querySelector<HTMLButtonElement>(`[data-quota-refresh="${key}"]`);
      button?.removeAttribute('aria-busy');
      if (message.error) {
        const detail = feedbackText({ message: message.error, ...(message.code && { code: message.code }) });
        cardRefreshFeedback.replaceChildren(detail, ' ',
          quotaRecoveryButton('Diagnostics', 'ui:showDiagnostics', 'quota-refresh'));
      }
      break;
    }
    case 'quotas:contextTitles':
      updateContextTitles(message.provider, message.titles);
      break;
    case 'ui:maskEmails':
      maskEmails.setAttribute('aria-pressed', String(message.enabled));
      maskEmails.disabled = false;
      break;
    case 'ui:maskEmailsSaved':
      maskEmails.removeAttribute('aria-busy');
      break;
    case 'live:clearTitles':
      for (const provider of contextTitles.keys()) updateContextTitles(provider);
      dashboardActivity.handle(message);
      break;
    case 'live:update':
    case 'quotas:hookStatus':
    case 'alerts:update':
    case 'alerts:strip':
    case 'alerts:settingsResult':
    case 'alerts:quiet':
    case 'alerts:snoozeSaved':
      dashboardActivity.handle(message);
      break;
    case 'relay:update':
    case 'relay:healthUpdate':
    case 'relay:cancelResult':
    case 'relay:recoverResult':
    case 'relay:reviewResult':
    case 'relay:applyResult':
    case 'relay:abandonResult':
    case 'relay:logsResult':
      relayPanel.handle(message);
      break;
    case 'relay:runningCount':
      relayCount.hidden = message.count === 0;
      relayCount.textContent = String(message.count);
      if (message.count) relayTab.setAttribute('aria-label', `Relay, ${message.count} running ${message.count === 1 ? 'job' : 'jobs'}`);
      else relayTab.removeAttribute('aria-label');
      break;
    case 'ui:feedback':
      switch (message.scope) {
        case 'quotaDisplay':
          togglePercentMode.removeAttribute('aria-busy');
          quotaDisplayFeedback.textContent = feedbackText(message);
          break;
        case 'summary':
          copySummary.removeAttribute('aria-busy');
          summaryFeedback.textContent = feedbackText(message);
          break;
        case 'privacy':
          maskEmails.removeAttribute('aria-busy');
          privacyFeedback.textContent = feedbackText(message);
          break;
        case 'settings':
          settingsFeedback.textContent = feedbackText(message);
          break;
        case 'diagnostics':
          diagnosticsFeedback.textContent = feedbackText(message);
          break;
        case 'hookSetup':
          dashboardActivity.handle({ ...message, scope: message.scope });
          break;
        case 'quotas':
        case 'copilot': {
          const feedback = feedbackText(message);
          if (message.scope === 'quotas') {
            accountPanel.refreshFinished(refresh.disabled);
            refresh.disabled = false;
          }
          refreshFeedback.textContent = feedback;
          break;
        }
        case 'accounts':
          accountPanel.handle({ ...message, scope: message.scope });
          break;
        case 'live':
        case 'live:dismissSession':
        case 'alerts':
        case 'alerts:snooze':
          dashboardActivity.handle({ ...message, scope: message.scope });
          break;
      }
      break;
  }
});

function requestQuotaRefresh() {
  if (refresh.disabled) return;
  refresh.disabled = true;
  refreshFeedback.textContent = '';
  postMessage({ type: 'quotas:refresh' });
}

refresh.addEventListener('click', requestQuotaRefresh);

document.addEventListener('toggle', event => {
  const details = event.target;
  if (details instanceof HTMLDetailsElement && details.isConnected && details.dataset.disclosure) {
    state.setOpen(details.dataset.disclosure, details.open);
  }
}, true);

const initialize = () => {
  renderProviderCards('codex');
  renderProviderCards('claude');
  selectTab(state.tab, { initial: true });
};
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize, { once: true });
else initialize();
