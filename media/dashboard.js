const vscode = acquireVsCodeApi();
const dashboardProviders = JSON.parse(decodeURIComponent(document.body.dataset.providerCatalog));
const tabs = [...document.querySelectorAll('[role="tab"]')];
const quotaReading = document.getElementById('quota-reading');
const claudeReading = document.getElementById('claude-quota-reading');
const copilotQuota = document.getElementById('copilot-quota');
const copilotReading = document.getElementById('copilot-quota-reading');
const antigravityQuota = document.getElementById('antigravity-quota');
const antigravityReading = document.getElementById('antigravity-quota-reading');
const antigravityProfileHeading = document.getElementById('antigravity-profile-heading');
const refresh = document.getElementById('refresh');
const refreshFeedback = document.getElementById('refresh-feedback');
const savedQuotaProviders = [
  { provider: 'codex', container: document.getElementById('codex-saved-quotas'), heading: document.getElementById('codex-profile-heading') },
  { provider: 'claude', container: document.getElementById('claude-saved-quotas'), heading: document.getElementById('claude-profile-heading') },
  { provider: 'antigravity', container: document.getElementById('antigravity-saved-quotas'), heading: antigravityProfileHeading },
];
const antigravityPools = dashboardProviders.antigravity.pools;
let antigravityAccountCount = 0;
let antigravityHasActiveAccount = false;
const selectedConversations = new Map();
const contextSnapshots = new Map();
const contextTitles = new Map();
const accountPanel = new AccountPanel(vscode, requestQuotaRefresh);

function providerPresentation(id) {
  if (Object.hasOwn(dashboardProviders, id)) return dashboardProviders[id];
}

function providerDisplayName(id) {
  return providerPresentation(id)?.name ?? id;
}

function selectTab(selected, { focus = false, initial = false } = {}) {
  for (const tab of tabs) {
    const active = tab === selected;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !active;
  }
  if (focus) selected.focus();
  vscode.setState({ selectedTab: selected.id });
  vscode.postMessage({ type: initial ? 'ready' : 'tab:select', tab: selected.getAttribute('aria-controls') });
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', event => {
    const target = {
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (!Number.isInteger(target)) return;
    event.preventDefault();
    selectTab(tabs[target], { focus: true });
  });
}

function describeDuration(window) {
  if (window.durationMinutes === null) return window.kind === 'primary' ? 'Primary limit' : 'Secondary limit';
  const units = [[10080, 'week'], [1440, 'day'], [60, 'hour'], [1, 'minute']];
  for (const [minutes, label] of units) {
    if (window.durationMinutes % minutes === 0) {
      const amount = window.durationMinutes / minutes;
      return `${amount} ${label}${amount === 1 ? '' : 's'}`;
    }
  }
  return `${window.durationMinutes} minutes`;
}

function renderWindow(window, pace, name = describeDuration(window), usageText = `${Math.round(window.usedPercent)}% used`, showReset = true) {
  const resetTime = Date.parse(window.resetsAt ?? '');
  const reset = Number.isFinite(resetTime) ? new Date(resetTime) : undefined;
  const resetDue = reset !== undefined && resetTime <= Date.now();
  const group = document.createElement('div');
  group.className = 'quota';

  const label = document.createElement('div');
  label.className = 'quota-label';
  const period = document.createElement('span');
  period.textContent = name;
  const usage = document.createElement('strong');
  usage.textContent = resetDue ? 'Reset due' : usageText;
  label.append(period, usage);

  group.append(label);
  if (!resetDue) {
    const track = document.createElement('div');
    track.className = 'quota-track';
    const progress = document.createElement('progress');
    progress.value = window.usedPercent;
    progress.max = 100;
    progress.setAttribute('aria-label', `${period.textContent} usage`);
    track.append(progress);
    if (pace) {
      const tick = document.createElement('span');
      tick.className = 'quota-pace-tick';
      tick.style.left = `${pace.elapsedPercent}%`;
      tick.setAttribute('aria-hidden', 'true');
      track.append(tick);
      const details = quotaPaceDetails(pace);
      const resetLabel = reset ? ` · Resets ${reset.toLocaleString()}` : '';
      group.title = `${period.textContent}: ${usage.textContent}${resetLabel} · ${details}`;
      progress.setAttribute('aria-description', details);
    }
    group.append(track);
  }

  if (reset && showReset) {
    const description = document.createElement('p');
    description.className = 'muted';
    description.textContent = `${resetDue ? 'Scheduled reset was' : 'Resets'} ${reset.toLocaleString()}`;
    group.append(description);
  }

  return group;
}

function quotaPaceDetails(pace) {
  const elapsed = `${Math.round(pace.elapsedPercent)}% of the window elapsed`;
  if (!pace.forecast) return elapsed;
  if (pace.forecast.kind === 'stable') return `${elapsed} · Stable at current pace`;
  const rate = `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(pace.burnRatePerHour)}%/hr`;
  if (pace.forecast.kind === 'lasts') return `${elapsed} · ${rate} · At this pace it lasts until the reset`;
  const minutes = Math.ceil(pace.forecast.minutes);
  const time = minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${elapsed} · ${rate} · At this pace it ${minutes === 0 ? 'has run out' : `runs out in ${time}`}`;
}

window.addEventListener('message', ({ data: message }) => {
  switch (message?.type) {
    case 'accounts:busy':
    case 'accounts:details':
    case 'accounts:readRejected':
    case 'accounts:changed':
    case 'accounts:policySaved':
      accountPanel.handle(message);
      break;
    case 'quotas:profile':
      renderProfile(message.snapshot);
      break;
    case 'quotas:update':
      renderSavedQuotas(message.cards);
      refresh.disabled = false;
      accountPanel.refreshFinished();
      refreshFeedback.hidden = true;
      break;
    case 'quotas:contextTitles':
      updateContextTitles(message.provider, message.titles);
      break;
    case 'live:clearTitles':
      for (const provider of contextTitles.keys()) updateContextTitles(provider);
      dashboardActivity.handle(message);
      break;
    case 'live:update':
    case 'alerts:update':
    case 'alerts:settingsSaved':
      dashboardActivity.handle(message);
      break;
    case 'ui:feedback':
      showFeedback(message);
      break;
  }
});

function updateContextTitles(provider, titles) {
  if (JSON.stringify(titles) === JSON.stringify(contextTitles.get(provider))) return;
  if (titles) contextTitles.set(provider, titles);
  else contextTitles.delete(provider);
  const reading = contextSnapshots.get(provider);
  if (reading) renderProfile(reading);
}

function renderProfile(snapshot) {
  switch (snapshot.provider) {
    case 'copilot':
      renderCopilotQuota(snapshot);
      break;
    case 'antigravity':
      contextSnapshots.set(snapshot.provider, snapshot);
      renderAntigravityQuota(snapshot);
      break;
    case 'codex':
      contextSnapshots.set(snapshot.provider, snapshot);
      renderQuotaSnapshot(snapshot);
      break;
    case 'claude':
      renderQuotaSnapshot(snapshot);
      break;
  }
}

function feedbackText(message) {
  return message.code ? `${message.message} (${message.code})` : message.message;
}

function showFeedback(message) {
  if (message.scope === 'quotas' || message.scope === 'copilot') {
    if (message.scope === 'quotas') {
      refresh.disabled = false;
      accountPanel.refreshFinished(feedbackText(message));
    }
    refreshFeedback.textContent = feedbackText(message);
    refreshFeedback.hidden = false;
  } else if (message.scope === 'accounts') {
    accountPanel.handle(message);
  } else {
    dashboardActivity.handle(message);
  }
}

function renderSavedQuotas(cards) {
  for (const { provider, container, heading } of savedQuotaProviders) {
    const accounts = cards.filter(card => card.provider === provider);
    const previous = new Map([...container.children].map(panel => [panel.dataset.accountId, panel]));
    const activeElement = document.activeElement;
    const focused = activeElement?.closest('.saved-quota-card');
    const panels = accounts.map(card => renderSavedQuota(card, previous.get(card.accountId)?.querySelector('details').open));
    container.replaceChildren(...panels);
    heading.hidden = accounts.length === 0;
    if (focused && previous.get(focused.dataset.accountId) === focused) {
      const index = accounts.findIndex(card => card.accountId === focused.dataset.accountId);
      const panel = panels[index];
      const switchButton = activeElement.matches('.saved-quota-switch') && panel?.querySelector('.saved-quota-switch');
      (switchButton || panel?.querySelector('summary'))?.focus();
    }
    if (provider === 'antigravity') {
      antigravityAccountCount = accounts.length;
      antigravityHasActiveAccount = accounts.some(card => card.isActive);
      const profile = contextSnapshots.get(provider);
      if (profile) renderAntigravityQuota(profile);
    }
  }
}

function renderSavedQuota(card, open = card.isActive) {
  const group = document.createElement('div');
  group.className = 'saved-quota-card';
  group.dataset.accountId = card.accountId;
  const details = document.createElement('details');
  details.open = open;
  const summary = document.createElement('summary');
  const label = document.createElement('strong');
  label.textContent = card.accountLabel;
  summary.append(label);
  if (card.isActive) {
    const active = document.createElement('span');
    active.className = 'badge';
    active.textContent = 'Active';
    summary.append(active);
  }
  if (card.planTier) summary.append(` · ${card.planTier}`);
  details.append(summary);

  const preview = document.createElement('div');
  preview.className = 'saved-quota-preview';
  const noData = { 'auth-required': 'Sign-in required.', unreadable: 'Could not read quota data.', unavailable: 'Quota service unavailable.' };
  if (card.windows.length) {
    for (const quota of card.windows) {
      const pool = antigravityPools[quota.pool];
      const pace = card.pace?.[pool ? `${quota.pool}:${quota.kind}` : quota.kind];
      const name = pool ? `${pool} · ${describeDuration(quota)}` : undefined;
      details.append(renderWindow(quota, pace, name));
      preview.append(renderWindow(quota, pace, name, undefined, false));
    }
  } else {
    const message = noData[card.status] ?? 'No quota reading.';
    const note = document.createElement('p');
    note.className = 'muted';
    note.textContent = message;
    details.append(note);
    preview.append(message);
  }

  const grants = renderResetGrants(card.resetGrants);
  if (grants) details.append(grants);
  if (card.observedAt) {
    const observed = document.createElement('p');
    observed.className = 'muted';
    const source = card.source === 'cached-inactive' ? 'Cached reading' : 'Last received';
    observed.textContent = `${source} ${new Date(card.observedAt).toLocaleString()}`;
    details.append(observed);
  }
  if (card.hint) {
    const hint = document.createElement('p');
    hint.className = 'muted';
    hint.textContent = card.hint;
    details.append(hint);
  }
  group.append(details, preview);
  if (!card.isActive) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'saved-quota-switch';
    button.textContent = 'Switch';
    button.setAttribute('aria-label', `Switch to ${card.accountLabel}`);
    accountPanel.wireAction(button, () => ({ action: 'switch', provider: card.provider, accountId: card.accountId }));
    group.append(button);
  }
  return group;
}

function renderCopilotQuota(snapshot) {
  copilotQuota.hidden = snapshot.disabled === true;
  if (snapshot.status === 'auth-required') {
    const message = document.createElement('p');
    message.textContent = 'Connect GitHub to see Copilot usage.';
    const signIn = document.createElement('button');
    signIn.type = 'button';
    signIn.className = 'connect-github';
    signIn.textContent = 'Connect GitHub';
    signIn.addEventListener('click', () => vscode.postMessage({ type: 'copilot:signIn' }));
    copilotReading.replaceChildren(message, signIn);
    return;
  }
  if (snapshot.status !== 'available') {
    copilotReading.textContent = 'Copilot Premium usage is unavailable.';
    return;
  }
  const { used, limit, unit, resetDate } = snapshot.premium;
  const amount = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
  const name = unit === 'credits' ? 'Copilot AI credits' : 'Premium requests';
  const observed = document.createElement('p');
  observed.className = 'muted';
  observed.textContent = `Last received ${new Date(snapshot.observedAt).toLocaleString()}`;
  const usage = used === null ? undefined : `${amount.format(used)} / ${amount.format(limit)} used`;
  const quota = renderWindow(snapshot.windows[0], undefined, name, usage);
  if (resetDate) {
    const reset = document.createElement('p');
    reset.className = 'muted';
    const calendarDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(resetDate));
    reset.textContent = `Reset date ${calendarDate}`;
    quota.append(reset);
  }
  copilotReading.replaceChildren(quota, observed);
}

function renderAntigravityQuota(snapshot) {
  antigravityQuota.hidden = snapshot.disabled === true;
  antigravityReading.hidden = antigravityHasActiveAccount && !snapshot.context;
  antigravityProfileHeading.hidden = !antigravityAccountCount || antigravityReading.hidden;
  if (antigravityQuota.hidden || antigravityReading.hidden) return;
  if (snapshot.status !== 'available') {
    antigravityReading.textContent = 'Quota usage is unavailable from the local Antigravity hub.';
    return;
  }
  const restoreFocus = antigravityReading.contains(document.activeElement) && document.activeElement?.matches('.conversation-context select');
  if (antigravityHasActiveAccount && snapshot.context) {
    antigravityReading.replaceChildren(renderConversationContext(snapshot.context, 'antigravity', providerDisplayName('antigravity')));
    if (restoreFocus) antigravityReading.querySelector('.conversation-context select')?.focus();
    return;
  }
  const groups = [];
  for (const [pool, label] of Object.entries(antigravityPools)) {
    const windows = snapshot.windows.filter(window => window.pool === pool);
    if (!windows.length) continue;
    const heading = document.createElement('h4');
    heading.textContent = label;
    groups.push(heading, ...windows.map(window => renderWindow(window, snapshot.pace?.[`${pool}:${window.kind}`])));
  }
  const observed = document.createElement('p');
  observed.className = 'muted';
  const source = snapshot.source === 'cli' ? ' from Antigravity CLI' : '';
  observed.textContent = `Last received${source} ${new Date(snapshot.observedAt).toLocaleString()}`;
  if (!groups.length) groups.push('Quota usage is unavailable from the local Antigravity hub.');
  if (snapshot.context) groups.push(renderConversationContext(snapshot.context, 'antigravity', providerDisplayName('antigravity')));
  antigravityReading.replaceChildren(...groups, observed);
  if (restoreFocus) antigravityReading.querySelector('.conversation-context select')?.focus();
}

function renderQuotaSnapshot(snapshot) {
  const codex = snapshot.provider === 'codex';
  const container = codex ? quotaReading : claudeReading;
  const restoreFocus = codex && container.contains(document.activeElement) && document.activeElement?.matches('.conversation-context select');
  if (snapshot.status !== 'available') {
    container.textContent = codex
      ? (snapshot.status === 'unreadable' ? 'Codex session logs could not be read.' : 'No quota reading found in recent Codex session logs.')
      : (snapshot.status === 'unreadable' ? 'Stored Claude Code usage could not be read.' : 'Set up the AgentDeck status line in Claude Code to see usage.');
    return;
  }

  const observed = document.createElement('p');
  observed.className = 'muted';
  observed.textContent = `Last received ${new Date(snapshot.observedAt).toLocaleString()}`;
  const sections = snapshot.windows.map(window => renderWindow(window, snapshot.pace?.[window.kind]));
  const grants = renderResetGrants(snapshot.resetGrants);
  if (grants) sections.push(grants);
  if (snapshot.context) {
    if (!snapshot.windows.length) {
      const message = document.createElement('p');
      message.className = 'muted';
      message.textContent = 'Subscription limit readings are unavailable.';
      sections.push(message);
    }
    const name = providerDisplayName(snapshot.provider);
    sections.push(codex ? renderConversationContext(snapshot.context, 'codex', name) : renderContext(snapshot.context, name));
  }
  container.replaceChildren(...sections, observed);
  if (restoreFocus) container.querySelector('.conversation-context select')?.focus();
}

function renderResetGrants(grants = []) {
  const now = Date.now();
  const available = grants.filter(grant => grant.expiresAt === null || Date.parse(grant.expiresAt) > now);
  if (!available.length) return;
  const names = { full: 'Full reset (Weekly + 5 hr)', 'five-hour': '5-hour reset', weekly: 'Weekly reset',
    fable: 'Fable reset', other: 'Usage limit reset' };
  function describe(grant) {
    const expires = grant.expiresAt ? ` · Expires ${new Date(grant.expiresAt).toLocaleString()}` : '';
    const name = Object.hasOwn(names, grant.kind) ? names[grant.kind] : names.other;
    return `${name}${grant.count > 1 ? ` ×${grant.count}` : ''}${expires}`;
  }
  const group = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = `Usage limit resets · ${describe(available[0])}`;
  const items = document.createElement('ul');
  for (const grant of available) {
    const row = document.createElement('li');
    row.textContent = describe(grant);
    items.append(row);
  }
  group.append(summary, items);
  return group;
}

function renderConversationContext(context, provider, label) {
  const group = document.createElement('div');
  group.className = 'conversation-context';
  const selection = document.createElement('select');
  selection.setAttribute('aria-label', `${label} context conversation`);
  const readout = document.createElement('div');
  const titles = contextTitles.get(provider) ?? {};
  for (const [index, conversation] of context.conversations.entries()) {
    const option = document.createElement('option');
    option.value = conversation.sessionId;
    const title = Object.hasOwn(titles, conversation.sessionId) ? titles[conversation.sessionId] : undefined;
    option.textContent = `${index === 0 ? 'Latest · ' : ''}${title ?? new Date(conversation.observedAt).toLocaleString()}`;
    selection.append(option);
  }
  const selected = context.conversations.find(row => row.sessionId === selectedConversations.get(provider)) ?? context.active;
  selection.value = selected.sessionId;
  readout.append(renderContext(selected, label));
  selection.addEventListener('change', () => {
    const conversation = context.conversations.find(row => row.sessionId === selection.value);
    if (!conversation) return;
    if (conversation.sessionId === context.active.sessionId) selectedConversations.delete(provider);
    else selectedConversations.set(provider, conversation.sessionId);
    readout.replaceChildren(renderContext(conversation, label));
  });
  group.append(readout, selection);
  return group;
}

function renderContext(context, provider) {
  const group = document.createElement('div');
  group.className = 'quota';
  const label = document.createElement('div');
  label.className = 'quota-label';
  const name = document.createElement('span');
  name.textContent = 'Context';
  const usage = document.createElement('strong');
  const tokenCount = Number.isFinite(context.usedTokens) ? context.usedTokens.toLocaleString() : undefined;
  const hasPercent = Number.isFinite(context.usedPercent);
  usage.textContent = hasPercent ? `${Math.round(context.usedPercent)}% used` :
    tokenCount ? `${tokenCount} input tokens` : 'Usage unavailable';
  label.append(name, usage);
  group.append(label);
  if (!hasPercent) return group;
  const progress = document.createElement('progress');
  progress.value = context.usedPercent;
  progress.max = 100;
  progress.setAttribute('aria-label', `${provider} context usage`);
  group.append(progress);
  if (Number.isFinite(context.capacityTokens)) {
    const capacity = document.createElement('p');
    capacity.className = 'muted';
    capacity.textContent = tokenCount ? `${tokenCount} / ${context.capacityTokens.toLocaleString()} tokens used`
      : `${context.capacityTokens.toLocaleString()} token context window`;
    group.append(capacity);
  }
  return group;
}

function requestQuotaRefresh() {
  if (refresh.disabled) return;
  refresh.disabled = true;
  refreshFeedback.hidden = true;
  accountPanel.refreshStarted();
  vscode.postMessage({ type: 'quotas:refresh' });
}

refresh.addEventListener('click', requestQuotaRefresh);

document.addEventListener('DOMContentLoaded', () => {
  selectTab(tabs.find(tab => tab.id === vscode.getState()?.selectedTab) ?? tabs[0], { initial: true });
}, { once: true });
