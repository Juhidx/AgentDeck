import { DEFAULT_PROVIDER_ORDER, normalizeProviderOrder, PROVIDER_CATALOG, type LiveProvider, type Provider } from '../shared/providers.js';
import { activeQuotaAccount, availableResetGrants, contextModelLabel, contextTokenDetails, displayedQuotaPercent, localQuotaWindows,
  quotaPaceDetails, quotaReadErrorCode, quotaRefreshKey, quotaResetTiming, quotaWarning, type AntigravityContextSnapshot,
  type AntigravityConversationContext, type ClaudeContextReading, type QuotaPace, type QuotaPercentMode, type QuotaRefreshTarget,
  type QuotaWindow, type UsageResetGrant } from '../shared/quotas.js';
import type { ContextTitleProvider, DashboardQuota, ExtensionToWebview, QuotaOptIns, SavedQuotasUpdate, SidebarTab } from '../shared/rpc.js';
import { AccountPanel } from './accounts.js';
import { createActivityPanel } from './activity.js';
import { createProviderBadge, element, feedbackText, type PostMessage } from './dom.js';

import { keyed, patch } from './patch.js';
import { RelayPanel } from './relay.js';
import { DashboardState } from './state.js';

declare function acquireVsCodeApi(): {
  postMessage: PostMessage;
  getState(): unknown;
  setState(state: unknown): void;
};

type QuotaFor<P extends DashboardQuota['provider']> = Extract<DashboardQuota, { provider: P }>;
type SavedQuotaCard = SavedQuotasUpdate['cards'][number];

const vscode = acquireVsCodeApi();
const state = new DashboardState(vscode.getState(), next => vscode.setState(next));
const postMessage: PostMessage = message => vscode.postMessage(message);
const tabs = (['quotas', 'live', 'alerts', 'relay'] as const).map(tab => ({
  tab, button: element(`tab-${tab}`, HTMLButtonElement), panel: element(tab, HTMLElement),
}));
const quotaReading = element('quota-reading', HTMLElement);
const claudeReading = element('claude-quota-reading', HTMLElement);
const codexQuota = element('codex-quota', HTMLElement);
const claudeQuota = element('claude-quota', HTMLElement);
const openAccounts = element('open-accounts', HTMLButtonElement);
const codexOptIn = element('codex-opt-in', HTMLElement);
const claudeOptIn = element('claude-opt-in', HTMLElement);
element('codex-grant-settings', HTMLButtonElement).addEventListener('click', () => {
  postMessage({ type: 'ui:openSettings', query: 'agentDeck.codex.fetchResetGrants' });
});
element('claude-usage-settings', HTMLButtonElement).addEventListener('click', () => {
  postMessage({ type: 'ui:openSettings', query: 'agentDeck.claudeCode.fetchUsageLimits' });
});
const copilotQuota = element('copilot-quota', HTMLElement);
const copilotReading = element('copilot-quota-reading', HTMLElement);
const antigravityQuota = element('antigravity-quota', HTMLElement);
const antigravityReading = element('antigravity-quota-reading', HTMLElement);
const refresh = element('refresh', HTMLButtonElement);
const relayTab = element('tab-relay', HTMLButtonElement);
const relayCount = element('relay-count', HTMLElement);
const refreshFeedback = element('refresh-feedback', HTMLElement);
const cardRefreshFeedback = element('quota-card-refresh-feedback', HTMLElement);
const pendingCardRefreshes = new Set<string>();
const providerRefreshButtons = new Map((['codex', 'claude', 'copilot', 'antigravity'] as const).map(provider => {
  const control = element(`refresh-${provider}-quota`, HTMLButtonElement);
  wireCardRefresh(control, { provider });
  return [provider, control];
}));
const togglePercentMode = element('toggle-percent-mode', HTMLButtonElement);
const toggleReorderProviders = element('toggle-reorder-providers', HTMLButtonElement);
const quotaCards = element('quota-cards', HTMLElement);
const quotaDisplayFeedback = element('quota-display-feedback', HTMLElement);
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
  const visible = providerOrder.filter(id => !providerSections.get(id)?.hidden);
  const current = visible.indexOf(provider);
  const neighbor = visible[current + direction];
  if (current === -1 || !neighbor) return;
  const next = [...providerOrder];
  const from = next.indexOf(provider);
  const to = next.indexOf(neighbor);
  if (from === -1 || to === -1) return;
  next[from] = neighbor;
  next[to] = provider;
  applyProviderOrder(next);
  quotaDisplayFeedback.textContent = '';
  postMessage({ type: 'ui:setProviderOrder', order: next });
}
toggleReorderProviders.addEventListener('click', () => {
  const reordering = !quotaCards.classList.toggle('is-reordering');
  toggleReorderProviders.setAttribute('aria-pressed', String(!reordering));
  toggleReorderProviders.textContent = reordering ? 'Reorder' : 'Done';
  applyProviderOrder(providerOrder);
});
quotaCards.addEventListener('click', event => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const button = target.closest<HTMLButtonElement>('[data-move-provider]');
  if (!button || button.disabled) return;
  const provider = button.dataset.moveProvider as Provider | undefined;
  const direction = button.dataset.direction === '-1' ? -1 : button.dataset.direction === '1' ? 1 : undefined;
  if (provider && direction) moveProvider(provider, direction);
});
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
const savedQuotaProviders = {
  codex: { container: element('codex-saved-quotas', HTMLElement), heading: element('codex-profile-heading', HTMLElement), profile: quotaReading },
  claude: { container: element('claude-saved-quotas', HTMLElement), heading: element('claude-profile-heading', HTMLElement), profile: claudeReading },
  antigravity: { container: element('antigravity-saved-quotas', HTMLElement),
    heading: element('antigravity-profile-heading', HTMLElement), profile: antigravityReading },
};
const antigravityPools = PROVIDER_CATALOG.antigravity.pools;
const grantExpirationFormat = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});
const profileSnapshots = new Map<DashboardQuota['provider'], DashboardQuota>();
let savedQuotaCards: SavedQuotasUpdate['cards'] = [];
let quotaOptIns: QuotaOptIns | undefined;
let percentMode: QuotaPercentMode = 'used';
const contextTitles = new Map<ContextTitleProvider, Record<string, string>>();
const accountPanel = new AccountPanel(postMessage, renderAccountQuotaPreview);
const relayPanel = new RelayPanel(postMessage, () => {
  selectTab('quotas');
  accountPanel.open();
}, () => dashboardActivity.refreshRelayActions());
const dashboardActivity = createActivityPanel(postMessage, state,
  (jobId, provider, sessionKey) => relayPanel.liveActions(jobId, provider, sessionKey));

function providerDisplayName(provider: LiveProvider) {
  return PROVIDER_CATALOG[provider].name;
}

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

function describeDuration(window: QuotaWindow) {
  if (window.durationMinutes === null) return window.kind === 'primary' ? 'Primary limit' : 'Secondary limit';
  const units = [[10080, 'week'], [1440, 'day'], [60, 'hour'], [1, 'minute']] as const;
  for (const [minutes, label] of units) {
    if (window.durationMinutes % minutes === 0) {
      const amount = window.durationMinutes / minutes;
      return `${amount} ${label}${amount === 1 ? '' : 's'}`;
    }
  }
  return `${window.durationMinutes} minutes`;
}

function renderWindow(window: QuotaWindow, scope: string, pace: QuotaPace | undefined, name = describeDuration(window),
  usageText = `${displayedQuotaPercent(window.usedPercent, percentMode)}% ${percentMode}`, showReset = true, inline = false) {
  const reset = quotaResetTiming(window.resetsAt, Date.now());
  const resetDue = reset?.due;
  const group = keyed(document.createElement('div'), window.pool ? `${window.pool}:${window.kind}` : window.kind);
  group.className = inline && !resetDue ? 'quota quota-row' : 'quota';

  const label = document.createElement('div');
  label.className = 'quota-label';
  const period = document.createElement('span');
  period.className = 'quota-name';
  period.textContent = name;
  const usage = document.createElement('strong');
  usage.className = 'quota-pct';
  const warning = resetDue ? undefined : quotaWarning(window.usedPercent);
  usage.textContent = resetDue ? 'Reset due' : warning ? `${usageText} · ${warning}` : usageText;
  label.append(period, usage);
  const resetText = reset && (resetDue ? `${reset.summary} ${reset.localTime}` : `${reset.summary} (${reset.localTime})`);
  const timingDetails = [resetText, pace && !resetDue && quotaPaceDetails(pace)].filter(Boolean).join(' · ');
  group.title = [`${name}: ${usage.textContent}`, timingDetails].filter(Boolean).join(' · ');

  group.append(label);
  if (!resetDue) {
    const track = document.createElement('div');
    track.className = 'quota-track';
    const progress = document.createElement('progress');
    progress.className = 'quota-bar';
    if (window.usedPercent >= 90) progress.dataset.level = 'critical';
    else if (window.usedPercent >= 65) progress.dataset.level = 'warning';
    progress.value = displayedQuotaPercent(window.usedPercent, percentMode);
    progress.max = 100;
    progress.setAttribute('aria-label', `${scope} ${name} ${percentMode === 'left' ? 'remaining' : 'usage'}`);
    if (timingDetails) progress.setAttribute('aria-description', timingDetails);
    track.append(progress);
    if (pace) {
      const tick = document.createElement('span');
      tick.className = 'quota-pace-tick';
      const tickPercent = percentMode === 'left' ? 100 - pace.elapsedPercent : pace.elapsedPercent;
      tick.style.left = `${tickPercent}%`;
      tick.setAttribute('aria-hidden', 'true');
      track.append(tick);
    }
    group.append(track);
  }

  if (showReset) {
    if (reset && window.resetsAt) {
      const description = document.createElement(inline ? 'span' : 'p');
      description.className = inline ? 'quota-reset muted' : 'muted';
      const time = document.createElement('time');
      time.dateTime = window.resetsAt;
      if (inline) {
        time.textContent = resetDue ? 'Reset due' : reset.summary.replace(/^Resets in\s+/i, '');
        time.title = resetText ?? '';
        description.append(time);
      } else {
        time.textContent = reset.localTime;
        if (resetDue) description.append(`${reset.summary} `, time);
        else description.append(`${reset.summary} (`, time, ')');
      }
      group.append(description);
    } else if (inline) {
      const emptyReset = document.createElement('span');
      emptyReset.className = 'quota-reset muted';
      emptyReset.textContent = '–';
      group.append(emptyReset);
    }
  }

  return group;
}

window.addEventListener('message', ({ data: message }: MessageEvent<ExtensionToWebview>) => {
  switch (message?.type) {
    case 'accounts:busy':
    case 'accounts:details':
    case 'accounts:readRejected':
    case 'accounts:changed':
    case 'accounts:policySaved':
      accountPanel.handle(message);
      break;
    case 'quotas:profile': {
      profileSnapshots.set(message.snapshot.provider, message.snapshot);
      const button = providerRefreshButtons.get(message.snapshot.provider);
      if (button) button.disabled = false;
      renderProfile(message.snapshot);
      break;
    }
    case 'quotas:optIns':
      quotaOptIns = message;
      setQuotaSectionHidden(codexOptIn, message.codexResetGrants);
      setQuotaSectionHidden(claudeOptIn, message.claudeUsageLimits);
      renderSavedQuotas(savedQuotaCards);
      break;
    case 'quotas:display': {
      togglePercentMode.textContent = message.percentMode === 'used' ? 'Show left instead' : 'Show used instead';
      togglePercentMode.disabled = false;
      if (message.percentMode === percentMode) break;
      percentMode = message.percentMode;
      const copilot = profileSnapshots.get('copilot');
      if (copilot) renderProfile(copilot);
      renderSavedQuotas(savedQuotaCards);
      break;
    }
    case 'ui:percentModeSaved':
      togglePercentMode.removeAttribute('aria-busy');
      break;
    case 'ui:providerOrder':
      applyProviderOrder(message.order);
      break;
    case 'quotas:update':
      savedQuotaCards = message.cards;
      renderSavedQuotas(savedQuotaCards);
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

function updateContextTitles(provider: ContextTitleProvider, titles?: Record<string, string>) {
  if (JSON.stringify(titles) === JSON.stringify(contextTitles.get(provider))) return;
  if (titles) contextTitles.set(provider, titles);
  else contextTitles.delete(provider);
  const reading = profileSnapshots.get(provider);
  if (reading) renderProfile(reading);
}

function renderProfile(snapshot: DashboardQuota) {
  switch (snapshot.provider) {
    case 'copilot':
      renderCopilotQuota(snapshot);
      break;
    case 'antigravity':
      renderAntigravityQuota(snapshot);
      break;
    case 'codex':
      renderQuotaSnapshot(snapshot, codexQuota);
      break;
    case 'claude':
      renderQuotaSnapshot(snapshot, claudeQuota);
      break;
  }
}

function renderSavedQuotas(cards: SavedQuotasUpdate['cards']) {
  for (const provider of ['codex', 'claude', 'antigravity'] as const) {
    const { container } = savedQuotaProviders[provider];
    const accounts = cards.filter(card => card.provider === provider);
    patch(container, accounts.map(renderSavedQuota), id => {
      const accountId = id.slice(id.lastIndexOf(':') + 1);
      return savedQuotaToggle(provider, accountId) ?? refresh;
    });
    const profile = profileSnapshots.get(provider);
    if (profile) renderProfile(profile);
  }
  accountPanel.updateQuotaCards(cards);
}

function savedQuotaToggle(provider: SavedQuotaCard['provider'], accountId: string) {
  const { container } = savedQuotaProviders[provider];
  return [...container.querySelectorAll<HTMLButtonElement>('.saved-quota-toggle')]
    .find(button => button.dataset.focusId === `quota:${provider}:${accountId}`);
}

function localProfileView(snapshot: QuotaFor<SavedQuotaCard['provider']>) {
  const { provider } = snapshot;
  const { heading, profile } = savedQuotaProviders[provider];
  const active = activeQuotaAccount(savedQuotaCards, provider);
  const now = Date.now();
  const available = snapshot.status === 'available';
  const windows = available ? localQuotaWindows(snapshot.windows, active, now) : [];
  const grants = available && 'resetGrants' in snapshot && !visibleResetGrants(provider, active?.resetGrants, now).length
    ? visibleResetGrants(provider, snapshot.resetGrants, now) : [];
  const hasLocalDetails = windows.length > 0 || grants.length > 0 || (available && !!snapshot.context);
  if (active && !hasLocalDetails && profile.contains(document.activeElement)) {
    savedQuotaToggle(provider, active.accountId)?.focus();
  }
  const hasSavedCard = savedQuotaCards.some(card => card.provider === provider);
  profile.hidden = !!active && !hasLocalDetails;
  heading.hidden = profile.hidden || !hasSavedCard;
  return { profile, windows, grants, showUnavailableLimits: !active && !hasSavedCard && !windows.length };
}

function visibleResetGrants(provider: SavedQuotaCard['provider'], grants: UsageResetGrant[] | undefined, now: number) {
  if ((provider === 'codex' && quotaOptIns?.codexResetGrants === false) ||
      (provider === 'claude' && quotaOptIns?.claudeUsageLimits === false)) return [];
  return availableResetGrants(grants ?? [], now);
}

function resetGrantCountLabel(grants: UsageResetGrant[]): string {
  const count = grants.reduce((total, grant) => total + grant.count, 0);
  return count ? `${count} ${count === 1 ? 'reset' : 'resets'}` : '';
}

function quotaGroupHeader(title: string, showColumns: boolean, key: string): HTMLElement {
  const header = keyed(document.createElement('div'), key);
  header.className = 'quota-group-header';
  const heading = document.createElement('span');
  heading.className = 'quota-group-title';
  heading.textContent = title;
  header.append(heading);
  if (showColumns) {
    const cols = document.createElement('span');
    cols.className = 'quota-group-cols';
    cols.textContent = `${percentMode === 'left' ? 'Left' : 'Used'} · Resets in`;
    header.append(cols);
  }
  return header;
}

function renderSavedQuotaWindows(card: SavedQuotaCard, label: string, showReset: boolean): HTMLElement[] {
  const scope = `${providerDisplayName(card.provider)} ${label}`;
  if (!showReset) {
    return card.windows.map(window => {
      const pool = window.pool && antigravityPools[window.pool];
      const pace = card.pace?.[pool ? `${window.pool}:${window.kind}` : window.kind];
      const name = pool ? `${pool} · ${describeDuration(window)}` : undefined;
      return renderWindow(window, scope, pace, name, undefined, false, false);
    });
  }
  if (card.provider === 'antigravity') {
    const rows: HTMLElement[] = [];
    let first = true;
    for (const [pool, poolLabel] of Object.entries(antigravityPools)) {
      const poolWindows = card.windows.filter(window => window.pool === pool);
      if (!poolWindows.length) continue;
      rows.push(quotaGroupHeader(poolLabel, first, `pool:${pool}`));
      first = false;
      for (const window of poolWindows) {
        const pace = card.pace?.[`${pool}:${window.kind}`];
        rows.push(renderWindow(window, `${scope} ${poolLabel}`, pace, undefined, undefined, true, true));
      }
    }
    return rows;
  }
  return [
    quotaGroupHeader('Usage limits', true, 'limits'),
    ...card.windows.map(window => {
      const pace = card.pace?.[window.kind];
      return renderWindow(window, scope, pace, undefined, undefined, true, true);
    }),
  ];
}

function renderAccountQuotaPreview(card: SavedQuotaCard, label: string): HTMLElement | undefined {
  const resets = resetGrantCountLabel(visibleResetGrants(card.provider, card.resetGrants, Date.now()));
  if (!card.windows.length && !resets) return;
  const preview = keyed(document.createElement('div'), 'quota-preview');
  preview.className = 'account-quota-preview';
  const cached = card.source === 'cached-inactive' && card.windows.length > 0;
  if (cached || resets) {
    const status = document.createElement('p');
    status.className = 'muted';
    status.textContent = [cached ? 'Cached reading' : '', resets].filter(Boolean).join(' · ');
    preview.append(status);
  }
  if (card.windows.length) {
    const bars = document.createElement('div');
    bars.className = 'saved-quota-preview';
    bars.append(...renderSavedQuotaWindows(card, label, false));
    preview.append(bars);
  }
  return preview;
}

function renderSavedQuota(card: SavedQuotaCard) {
  const accountKey = `${card.provider}:${card.accountId}`;
  const disclosure = `quota:${accountKey}`;
  const scope = `${providerDisplayName(card.provider)} ${card.accountLabel}`;
  const open = state.isOpen(disclosure, card.isActive);
  const grants = visibleResetGrants(card.provider, card.resetGrants, Date.now());
  const resetLabel = resetGrantCountLabel(grants);
  const group = keyed(document.createElement('div'), accountKey);
  group.className = 'saved-quota-card';
  group.dataset.accountId = card.accountId;
  group.toggleAttribute('data-active', card.isActive);
  const header = document.createElement('div');
  header.className = 'saved-quota-header';
  const details = keyed(document.createElement('div'), 'details');
  details.id = `quota-body-${accountKey}`;
  details.hidden = !open;
  const summary = document.createElement('button');
  summary.type = 'button';
  summary.className = 'saved-quota-toggle';
  summary.dataset.focusId = disclosure;
  summary.setAttribute('aria-controls', details.id);
  summary.setAttribute('aria-expanded', String(open));
  const label = document.createElement('strong');
  label.textContent = card.accountLabel;
  summary.append(createProviderBadge(card.provider), ' ', label);
  if (card.isActive) {
    const active = document.createElement('span');
    active.className = 'badge badge-active';
    active.textContent = 'Active';
    summary.append(active);
  }
  if (card.planTier) {
    const plan = document.createElement('span');
    plan.className = 'plan-pill';
    plan.textContent = card.planTier;
    summary.append(plan);
  }
  if (card.source === 'cached-inactive' && card.windows.length) {
    const cached = document.createElement('span');
    cached.className = 'badge';
    cached.textContent = 'Cached';
    summary.append(cached);
  }
  if (resetLabel) {
    const badge = document.createElement('span');
    badge.className = 'badge quota-reset-count';
    badge.textContent = resetLabel;
    badge.hidden = open;
    summary.append(badge);
  }
  header.append(summary);

  const preview = document.createElement('div');
  preview.className = 'saved-quota-preview';
  preview.hidden = open;
  summary.onclick = event => {
    const button = event.currentTarget;
    if (!(button instanceof HTMLButtonElement)) return;
    const container = button.closest('.saved-quota-card');
    const body = container?.querySelector<HTMLElement>('[data-patch-key="details"]');
    const collapsed = container?.querySelector<HTMLElement>('.saved-quota-preview');
    if (!body || !collapsed) return;
    const expanded = body.hidden;
    state.setOpen(disclosure, expanded);
    button.setAttribute('aria-expanded', String(expanded));
    body.hidden = !expanded;
    collapsed.hidden = expanded;
    const resetBadge = button.querySelector<HTMLElement>('.quota-reset-count');
    if (resetBadge) resetBadge.hidden = expanded;
  };
  const noData = { 'auth-required': 'Sign-in required.', unreadable: 'Could not read quota data.', unavailable: 'Quota service unavailable.',
    available: 'No quota reading.', 'no-data': 'No quota reading.' };
  if (card.windows.length) {
    details.append(...renderSavedQuotaWindows(card, card.accountLabel, true));
    preview.append(...renderSavedQuotaWindows(card, card.accountLabel, false));
  } else {
    const message = quotaReadFeedback(card, noData[card.status] ?? 'No quota reading.');
    const note = document.createElement('p');
    note.className = 'muted';
    note.textContent = message;
    details.append(note);
    if (card.status === 'unreadable' || card.status === 'unavailable') {
      details.append(quotaRecoveryButton('Diagnostics', 'ui:showDiagnostics', accountKey));
    }
    preview.append(note.cloneNode(true));
  }

  const grantDetails = renderResetGrants(`grants:${accountKey}`, grants);
  if (grantDetails) details.append(grantDetails);
  if (card.hint) {
    const hint = document.createElement('p');
    hint.className = 'muted';
    hint.textContent = card.hint;
    details.append(hint);
  }
  if (card.observedAt) details.append(renderQuotaFooter(card.observedAt));
  group.append(header, details, preview);
  if (!card.isActive) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'saved-quota-switch dashboard-button';
    button.dataset.focusId = `switch:${accountKey}`;
    button.textContent = 'Switch';
    button.setAttribute('aria-label', `Switch to ${card.accountLabel}`);
    accountPanel.wireAction(button, () => ({ type: 'accounts:action', action: 'switch', provider: card.provider, accountId: card.accountId }));
    header.append(button);
  }
  const refreshCard = document.createElement('button');
  refreshCard.type = 'button';
  refreshCard.className = 'icon-button card-refresh';
  refreshCard.title = `Refresh ${scope} quota`;
  refreshCard.setAttribute('aria-label', `Refresh ${scope} quota`);
  refreshCard.append(createRefreshIcon());
  wireCardRefresh(refreshCard, { provider: card.provider, accountId: card.accountId });
  header.append(keyed(refreshCard, 'refresh'));
  return group;
}

function createRefreshIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'ui-icon');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const arc = document.createElementNS(ns, 'path');
  arc.setAttribute('d', 'M13.5 8a5.5 5.5 0 1 1-1.4-3.7');
  const head = document.createElementNS(ns, 'path');
  head.setAttribute('d', 'M13.5 2.5v2.8h-2.8');
  svg.append(arc, head);
  return svg;
}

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

function renderQuotaFooter(observedAt: string, label = 'Last received'): HTMLElement {
  const footer = document.createElement('footer');
  footer.className = 'quota-card-footer muted';
  const observation = document.createElement('span');
  const time = document.createElement('time');
  time.dateTime = observedAt;
  time.textContent = new Date(observedAt).toLocaleString();
  observation.append(`${label} `, time);
  footer.append(observation);
  return footer;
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

function quotaReadFeedback(snapshot: { status: DashboardQuota['status']; code?: unknown }, message: string) {
  const code = snapshot.status === 'unreadable' ? quotaReadErrorCode(snapshot.code) : undefined;
  return code ? feedbackText({ message, code }) : message;
}

function setQuotaSectionHidden(section: HTMLElement, hidden: boolean): void {
  if (hidden && section.contains(document.activeElement)) openAccounts.focus();
  if (section.hidden === hidden) return;
  section.hidden = hidden;
  applyProviderOrder(providerOrder);
}

function renderCopilotQuota(snapshot: QuotaFor<'copilot'>) {
  setQuotaSectionHidden(copilotQuota, snapshot.status !== 'available' && snapshot.disabled === true);
  if (copilotQuota.hidden) return;
  if (snapshot.status === 'auth-required') {
    const message = document.createElement('p');
    message.textContent = 'Connect GitHub to see Copilot usage.';
    const signIn = document.createElement('button');
    signIn.type = 'button';
    signIn.className = 'dashboard-button';
    signIn.dataset.focusId = 'copilot:sign-in';
    signIn.textContent = 'Connect GitHub';
    signIn.onclick = () => postMessage({ type: 'copilot:signIn' });
    patch(copilotReading, [message, signIn], () => refresh);
    return;
  }
  if (snapshot.status !== 'available') {
    const message = snapshot.status === 'unreadable' ? 'Could not read Copilot Premium usage.' : 'Copilot Premium usage is unavailable.';
    patch(copilotReading, [quotaReadFeedback(snapshot, message), ' ',
      quotaRecoveryButton('Diagnostics', 'ui:showDiagnostics', 'copilot')], () => refresh);
    return;
  }
  const { used, limit, unit, resetDate } = snapshot.premium;
  const amount = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
  const name = unit === 'credits' ? 'Copilot AI credits' : 'Premium requests';
  const usage = used === null || percentMode === 'left' ? undefined : `${amount.format(used)} / ${amount.format(limit)} used`;
  const quota = renderWindow(snapshot.windows[0], providerDisplayName(snapshot.provider), undefined, name, usage);
  if (resetDate) {
    const reset = document.createElement('p');
    reset.className = 'muted';
    const calendarDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(resetDate));
    reset.textContent = `Reset date ${calendarDate}`;
    quota.append(reset);
  }
  patch(copilotReading, [quota, renderQuotaFooter(snapshot.observedAt)], () => refresh);
}

function renderAntigravityQuota(snapshot: QuotaFor<'antigravity'>) {
  setQuotaSectionHidden(antigravityQuota, snapshot.status !== 'available' && snapshot.disabled === true);
  if (antigravityQuota.hidden) return;
  const { windows, showUnavailableLimits } = localProfileView(snapshot);
  if (antigravityReading.hidden) return;
  if (snapshot.status !== 'available') {
    const message = snapshot.status === 'unreadable' ? 'Could not read Antigravity quota data.' : 'Quota usage is unavailable from the local Antigravity hub.';
    patch(antigravityReading, [quotaReadFeedback(snapshot, message), ' ',
      quotaRecoveryButton('Diagnostics', 'ui:showDiagnostics', 'antigravity')], () => refresh);
    return;
  }
  const groups: (HTMLElement | string)[] = [];
  for (const [pool, label] of Object.entries(antigravityPools)) {
    const poolWindows = windows.filter(window => window.pool === pool);
    if (!poolWindows.length) continue;
    const heading = keyed(document.createElement('h4'), pool);
    heading.textContent = label;
    groups.push(heading, ...poolWindows.map(window =>
      renderWindow(window, `${providerDisplayName(snapshot.provider)} ${label}`, snapshot.pace?.[`${pool}:${window.kind}`])));
  }
  const source = snapshot.source === 'cli' ? 'Last received from Antigravity CLI' : 'Last received';
  if (showUnavailableLimits) groups.push('Quota usage is unavailable from the local Antigravity hub.');
  if (snapshot.context) groups.push(renderConversationContext(snapshot.context, 'antigravity', providerDisplayName('antigravity')));
  patch(antigravityReading, [...groups, renderQuotaFooter(snapshot.observedAt, source)], () => refresh);
}

function renderQuotaSnapshot(snapshot: QuotaFor<'codex' | 'claude'>, section: HTMLElement) {
  setQuotaSectionHidden(section, snapshot.status !== 'available' && snapshot.disabled === true);
  if (section.hidden) return;
  const { profile: container, windows, grants, showUnavailableLimits } = localProfileView(snapshot);
  if (container.hidden) return;
  if (snapshot.status !== 'available') {
    const { provider, status } = snapshot;
    const name = providerDisplayName(provider);
    const showDiagnostics = status === 'unreadable' || status === 'unavailable';
    const message = {
      unreadable: `Could not read ${name} usage data.`,
      unavailable: `${name} quota usage is unavailable.`,
      'auth-required': `Sign in to ${name} to refresh usage data.`,
      'no-data': provider === 'codex' ? 'Run a Codex turn to populate local quota readings.' :
        'Set up the AgentDeck status line in Claude Code to see usage.',
    }[status];
    const sections: (HTMLElement | string)[] = [quotaReadFeedback(snapshot, message)];
    if (showDiagnostics) sections.push(' ', quotaRecoveryButton('Diagnostics', 'ui:showDiagnostics', provider));
    else if (provider === 'claude' && status === 'no-data') {
      sections.push(' ', quotaRecoveryButton('Status line setup', 'ui:openHookSetup', provider));
    }
    patch(container, sections, () => refresh);
    return;
  }

  const sections: (HTMLElement | string)[] = [];
  sections.push(...windows.map(window => renderWindow(window, providerDisplayName(snapshot.provider), snapshot.pace?.[window.kind])));
  const grantDetails = renderResetGrants(`grants:${snapshot.provider}`, grants);
  if (grantDetails) sections.push(grantDetails);
  if (showUnavailableLimits) sections.push('Subscription limit readings are unavailable.');
  if (snapshot.context) {
    const name = providerDisplayName(snapshot.provider);
    sections.push(snapshot.provider === 'codex' ? renderConversationContext(snapshot.context, 'codex', name) : renderContext(snapshot.context, name));
  }
  patch(container, [...sections, renderQuotaFooter(snapshot.observedAt)], () => refresh);
}

function renderResetGrants(disclosure: string, grants: UsageResetGrant[]) {
  const first = grants[0];
  if (!first) return;
  const names = { full: 'Full reset (Weekly + 5 hr)', 'five-hour': '5-hour reset', weekly: 'Weekly reset',
    fable: 'Fable reset', other: 'Usage limit reset' };
  function appendDescription(target: HTMLElement, grant: UsageResetGrant) {
    const name = Object.hasOwn(names, grant.kind) ? names[grant.kind] : names.other;
    target.append(`${name}${grant.count > 1 ? ` ×${grant.count}` : ''}`);
    if (!grant.expiresAt) return;
    const expires = document.createElement('time');
    expires.dateTime = grant.expiresAt;
    expires.textContent = grantExpirationFormat.format(new Date(grant.expiresAt));
    target.append(' · Expires ', expires);
  }
  const group = keyed(document.createElement('details'), disclosure);
  group.dataset.disclosure = disclosure;
  group.open = state.isOpen(disclosure);
  const summary = document.createElement('summary');
  summary.dataset.focusId = disclosure;
  summary.append('Usage limit resets · ');
  appendDescription(summary, first);
  const items = document.createElement('ul');
  for (const grant of grants) {
    const row = document.createElement('li');
    appendDescription(row, grant);
    items.append(row);
  }
  group.append(summary, items);
  return group;
}

function renderConversationContext(context: AntigravityContextSnapshot, provider: ContextTitleProvider, label: string) {
  const group = document.createElement('div');
  group.className = 'conversation-context';
  const selection = document.createElement('select');
  selection.dataset.focusId = `context:${provider}`;
  selection.setAttribute('aria-label', `${label} context conversation`);
  const readout = document.createElement('div');
  const titles = contextTitles.get(provider) ?? {};
  for (const [index, conversation] of context.conversations.entries()) {
    const option = keyed(document.createElement('option'), conversation.sessionId);
    option.value = conversation.sessionId;
    const title = Object.hasOwn(titles, conversation.sessionId) ? titles[conversation.sessionId] : undefined;
    option.textContent = `${index === 0 ? 'Latest · ' : ''}${title ?? new Date(conversation.observedAt).toLocaleString()}`;
    selection.append(option);
  }
  const selected = context.conversations.find(row => row.sessionId === state.selectedConversation(provider)) ?? context.active;
  selection.value = selected.sessionId;
  readout.append(renderContext(selected, label));
  selection.onchange = event => {
    const select = event.currentTarget;
    if (!(select instanceof HTMLSelectElement)) return;
    const conversation = context.conversations.find(row => row.sessionId === select.value);
    if (!conversation) return;
    state.selectConversation(provider, conversation.sessionId);
    const currentReadout = select.previousElementSibling;
    if (currentReadout instanceof HTMLElement) patch(currentReadout, [renderContext(conversation, label)]);
  };
  group.append(readout, selection);
  return group;
}

function renderContext(context: AntigravityConversationContext | ClaudeContextReading, provider: string) {
  const group = document.createElement('div');
  group.className = 'quota';
  const label = document.createElement('div');
  label.className = 'quota-label';
  const name = document.createElement('span');
  const model = contextModelLabel(context);
  name.textContent = model ? `Context · ${model}` : 'Context';
  const usage = document.createElement('strong');
  const usedTokens = typeof context.usedTokens === 'number' && Number.isSafeInteger(context.usedTokens) ? context.usedTokens : undefined;
  const tokenCount = usedTokens?.toLocaleString();
  const { usedPercent } = context;
  const hasPercent = usedPercent !== null && Number.isFinite(usedPercent);
  usage.textContent = hasPercent ? `${Math.round(usedPercent)}% used` :
    tokenCount ? `${tokenCount} input tokens` : 'Usage unavailable';
  label.append(name, usage);
  group.append(label);
  if (!hasPercent) return group;
  const progress = document.createElement('progress');
  progress.className = 'quota-bar';
  progress.value = usedPercent;
  progress.max = 100;
  progress.setAttribute('aria-label', `${provider} context usage`);
  group.append(progress);
  const tokenDetails = contextTokenDetails(context.capacityTokens, usedTokens);
  if (tokenDetails) {
    const capacity = document.createElement('p');
    capacity.className = 'muted';
    capacity.textContent = tokenDetails;
    group.append(capacity);
  }
  return group;
}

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

const initialize = () => selectTab(state.tab, { initial: true });
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize, { once: true });
else initialize();
