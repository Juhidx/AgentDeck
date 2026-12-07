import { isLiveProvider, PROVIDER_CATALOG, type LiveProvider } from '../shared/providers.js';
import type { AlertEvent, AlertQuietSettings, AlertRecord, AlertSettings } from '../shared/alerts.js';
import { relayJobLabel } from '../shared/relay.js';
import type { LiveTreeNode } from '../shared/live-tree.js';
import type { ActivityFeedbackScope, ActivityMessage, LiveRow, UiFeedback } from '../shared/rpc.js';
import type { SessionStatus } from '../shared/sessions.js';
import { durationLabel, element, feedbackText, type PostMessage } from './dom.js';

import { keyed, patch } from './patch.js';
import { isAlertFilter, type DashboardState } from './state.js';

interface WorkerSummary {
  running: number;
  waiting: number;
  ready: number;
  done: number;
  failed: number;
  providers: Map<LiveProvider, number>;
  latest?: LiveRow['last'];
}

interface LiveBranch extends LiveTreeNode {
  row: LiveRow;
  workers: LiveBranch[];
  summary: WorkerSummary;
}

function providerDisplayName(provider: LiveProvider) {
  return PROVIDER_CATALOG[provider].name;
}

export function createActivityPanel(postMessage: PostMessage, state: DashboardState) {
  const liveList = element('live-sessions', HTMLElement);
  const liveFeedback = element('live-feedback', HTMLElement);
  const liveFilter = element('live-filter', HTMLElement);
  const liveCount = element('live-count', HTMLElement);
  const cursorActivity = element('cursor-activity', HTMLElement);
  const kimiActivity = element('kimi-activity', HTMLElement);
  const historyList = element('alert-history', HTMLElement);
  const historyFeedback = element('alert-history-feedback', HTMLElement);
  const historyFilter = element('alert-filter', HTMLSelectElement);
  const settingsForm = element('alert-settings', HTMLFormElement);
  const saveButton = element('save-alerts', HTMLButtonElement);
  const feedback = element('alert-feedback', HTMLElement);
  const alertQuickControl = element('alert-quick-control', HTMLSelectElement);
  const alertQuickFeedback = element('alert-quick-feedback', HTMLElement);
  const titleSettings = element('title-settings', HTMLElement);
  const workerOrigins = { relay: 'MCP Relay', subagent: 'Subagent', swarm: 'Swarm' };
  const statusNames = {
    ready: 'Ready', active: 'Active', waiting: 'Needs input', finished: 'Finished',
    failed: 'Failed', interrupted: 'Interrupted', ended: 'Ended',
  };
  const eventNames: Readonly<Record<string, string>> = {
    sessionstart: 'Session started', sessionend: 'Session ended', userpromptsubmit: 'Prompt submitted', beforesubmitprompt: 'Prompt submitted',
    turnstarted: 'Turn started', preinvocation: 'Model invocation started',
    postinvocation: 'Model responded',
    posttooluse: 'Tool finished', posttoolusefailure: 'Tool failed',
    permissionrequest: 'Approval requested', permissionresult: 'Approval resolved',
    subagentstart: 'Subagent started', subagentstop: 'Subagent stopped', stop: 'Turn ended',
    stopfailure: 'Turn failed', interrupt: 'Turn interrupted', notification: 'Notification received',
    fleetqueued: 'Job queued', fleetrunning: 'Job running', fleetcancelling: 'Job cancelling',
    fleetdone: 'Job finished', fleetfailed: 'Job failed', fleetcancelled: 'Job cancelled',
    fleettimedout: 'Job timed out', fleetrunnerlost: 'Job runner lost',
  };
  const outcomeNames = {
    disabled: 'Desktop alerts off', muted: 'Muted', focused: 'VS Code was focused', filtered: 'Category turned off', 'short-turn': 'Below minimum duration',
    queued: 'Queued', sending: 'Sending', sent: 'Sent to desktop', failed: 'Desktop delivery failed',
  };
  const changedSettings = new Set<string>();
  const terminalStatuses = new Set<SessionStatus>(['finished', 'failed', 'interrupted', 'ended']);
  let sessions: LiveRow[] = [];
  let liveTree: LiveTreeNode[] = [];
  let activeCount = 0;
  let history: AlertRecord[] = [];
  let nextDismissibleAt = Infinity;
  let saving = false;
  let settingsLoaded = false;

  function textElement<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className?: string) {
    const element = document.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    return element;
  }

  function timeElement(value: string) {
    const time = new Date(value);
    const element = textElement('time', time.toLocaleString());
    element.dateTime = value;
    return element;
  }

  function renderLive() {
    const selectedProvider = state.liveFilter;
    const rows = new Map(sessions.map(row => [row.provider + ':' + row.sessionId, row]));
    function visibleBranch(node: LiveTreeNode, includeChildren = selectedProvider === 'all'): LiveBranch | undefined {
      const row = rows.get(node.key);
      if (!row) return;
      const matches = includeChildren || row.provider === selectedProvider;
      const workers = node.children.map(child => visibleBranch(child, matches)).filter(branch => branch !== undefined);
      if (matches || workers.length) return { ...node, row, workers, summary: workerSummary(workers) };
    }
    const roots = liveTree.map(node => visibleBranch(node)).filter(branch => branch !== undefined);
    const now = Date.now();
    nextDismissibleAt = sessions.reduce((next, row) => row.dismissibleAt > now ? Math.min(next, row.dismissibleAt) : next, Infinity);

    liveCount.hidden = activeCount === 0;
    liveCount.textContent = String(activeCount);
    liveCount.setAttribute('aria-label', `${activeCount} active or waiting sessions`);
    const empty = selectedProvider === 'all' ? 'No recent agent or job activity.' : 'No recent activity for this provider.';
    patch(liveList, roots.length ? [sessionList(roots)] : [empty], id => {
      const summaries = [...liveList.querySelectorAll<HTMLElement>('summary[data-focus-id]')];
      const key = id.replace(/^(?:summary:(?:workers:|completed:)?|remove:)/, '');
      const workers = id.startsWith('summary:completed:') &&
        summaries.find(control => control.dataset.focusId === 'summary:workers:' + key);
      const summary = workers || summaries.find(control => control.dataset.focusId === 'summary:' + key);
      return summary ?? liveFilter.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    });
  }

  function isWorking(row: LiveRow) {
    return row.status === 'active' || row.status === 'waiting';
  }

  function workerSummary(workers: LiveBranch[]) {
    const summary: WorkerSummary = { running: 0, waiting: 0, ready: 0, done: 0, failed: 0, providers: new Map() };
    const pending = [...workers];
    for (let branch = pending.pop(); branch; branch = pending.pop()) {
      const { row, workers: children } = branch;
      pending.push(...children);
      if (isWorking(row)) {
        summary[row.status === 'active' ? 'running' : 'waiting']++;
        summary.providers.set(row.provider, (summary.providers.get(row.provider) ?? 0) + 1);
        if (!summary.latest || row.last.occurredAt > summary.latest.occurredAt) summary.latest = row.last;
      } else if (row.status === 'ready') summary.ready++;
      else if (row.status === 'failed') summary.failed++;
      else summary.done++;
    }
    return summary;
  }

  function countsLabel(summary: WorkerSummary) {
    return (['running', 'waiting', 'ready', 'done', 'failed'] as const)
      .filter(status => summary[status]).map(status => `${summary[status]} ${status}`).join(' · ');
  }

  function sessionList(branches: LiveBranch[], nested = false) {
    const list = document.createElement('ul');
    list.className = 'session-list';
    for (const branch of branches) {
      const entry = keyed(document.createElement('li'), branch.key);
      entry.append(sessionCard(branch, nested));
      list.append(entry);
    }
    return list;
  }

  function disclosure(key: string, defaultOpen: boolean, className: string) {
    const details = keyed(document.createElement('details'), key);
    details.className = className;
    details.open = state.isOpen(key, defaultOpen);
    details.dataset.disclosure = key;
    return details;
  }

  function providerPill(provider: LiveProvider, count = 1) {
    const monogram = PROVIDER_CATALOG[provider].monogram;
    const pill = textElement('span', count > 1 ? `${monogram} ×${count}` : monogram, 'worker-provider');
    pill.title = providerDisplayName(provider);
    return pill;
  }

  function workerPreview(summary: WorkerSummary) {
    const strip = textElement('span', '↳', 'worker-preview');
    strip.append(textElement('strong', countsLabel(summary)));
    for (const [provider, count] of summary.providers) strip.append(providerPill(provider, count));
    if (summary.latest) strip.append(textElement('span', eventName(summary.latest), 'worker-action'));
    return strip;
  }

  function workerPanel({ key, workers, summary }: LiveBranch) {
    const group = disclosure(`workers:${key}`, true, 'worker-group');
    const heading = textElement('summary', `Workers · ${countsLabel(summary)}`);
    heading.dataset.focusId = 'summary:workers:' + key;
    group.append(heading);
    const box = document.createElement('div');
    box.className = 'worker-rail';
    const rank = (branch: LiveBranch) => isWorking(branch.row) ? 0
      : branch.summary.latest || !terminalStatuses.has(branch.row.status) ? 1 : 2;
    const sorted = [...workers].sort((a, b) => rank(a) - rank(b) ||
      b.row.last.occurredAt.localeCompare(a.row.last.occurredAt) || a.key.localeCompare(b.key));
    const completed = sorted.filter(branch => rank(branch) === 2);
    const folded = completed.slice(3);
    box.append(sessionList(sorted.slice(0, sorted.length - folded.length), true));
    if (folded.length) {
      const more = disclosure(`completed:${key}`, false, 'completed-workers');
      const heading = textElement('summary', `Show ${folded.length} more completed`);
      heading.dataset.focusId = 'summary:completed:' + key;
      more.append(heading, sessionList(folded, true));
      box.append(more);
    }
    group.append(box);
    return group;
  }

  function sessionCard(branch: LiveBranch, nested: boolean) {
    const { row, key, workers, summary: workerCounts, viaProvider } = branch;
    const details = disclosure(`session:${key}`, false, nested ? 'session-card worker-card' : 'session-card');
    details.dataset.session = key;
    details.dataset.status = row.status;
    const summary = document.createElement('summary');
    summary.dataset.focusId = 'summary:' + key;
    const provider = providerDisplayName(row.provider);
    const isJob = row.source === 'fleet' || row.source === 'shell';
    const label = row.relayJobId || isJob ? `${provider} job` : row.origin === 'swarm' ? `${provider} worker` :
      row.parentSessionId || row.isSubagent ? `${provider} subagent` : provider;
    if (nested) summary.append(providerPill(row.provider));
    summary.append(textElement('strong', label));
    const name = row.displayTitle || row.projectLabel;
    if (name) {
      const title = textElement('span', name, 'session-title');
      title.title = name;
      summary.append(title);
    }
    const statusText = nested && row.status === 'active' ? 'Running' : statusNames[row.status] ?? row.status;
    const status = textElement('span', statusText, 'session-status');
    status.dataset.status = row.status;
    summary.append(status);
    if (nested) {
      const origin = (row.origin && workerOrigins[row.origin]) ?? (row.relayJobId ? workerOrigins.relay :
        row.parentSessionId || row.isSubagent ? workerOrigins.subagent : undefined);
      if (origin) summary.append(textElement('span', origin, 'worker-tag'));
      if (viaProvider) summary.append(textElement('span', `via ${providerDisplayName(viaProvider)}`, 'worker-tag'));
      const end = terminalStatuses.has(row.status) ? Date.parse(row.last.occurredAt) : Date.now();
      const started = Date.parse(row.startedAt);
      const elapsed = textElement('time', durationLabel(end - started), 'worker-elapsed');
      if (isWorking(row)) elapsed.dataset.runningSince = String(started);
      summary.append(elapsed, textElement('span', eventName(row.last), 'worker-action'));
    }
    if (row.detachedFromParent) {
      const parent = row.parentProvider ?? row.provider;
      summary.append(textElement('span', `Detached from ${providerDisplayName(parent)}`, 'session-status'));
    }
    if (row.contextPercent !== undefined) {
      const context = textElement('span', `Ctx ${Math.round(row.contextPercent)}%`, 'session-status');
      context.title = 'Context window used';
      summary.append(context);
    }
    if (row.accountLabel) {
      const account = textElement('span', row.accountLabel, 'badge');
      account.title = `Account ${row.accountLabel}`;
      summary.append(account);
    }
    const shortId = textElement('code', (isJob ? row.sessionId.slice(6) : row.sessionId).slice(0, 12), 'session-id');
    shortId.title = row.sessionId;
    summary.append(shortId);
    if (workers.length) summary.append(workerPreview(workerCounts));
    details.append(summary);

    const timeline = document.createElement('dl');
    timeline.append(textElement('dt', 'Last action'), eventDetail(row.last));
    const trail = row.trail ?? (row.previous ? [row.previous] : []);
    if (trail.length) timeline.append(textElement('dt', 'Before that'), ...trail.map(eventDetail));
    if (row.progress) {
      const { step, total } = row.progress;
      timeline.append(textElement('dt', 'Progress'), textElement('dd', total ? `${step} of ${total}` : `Step ${step}`));
    }
    if (row.heartbeatAt && row.status === 'active') {
      const heartbeat = document.createElement('dd');
      heartbeat.append(timeElement(row.heartbeatAt));
      timeline.append(textElement('dt', 'Last heartbeat'), heartbeat);
    }
    const started = document.createElement('dd');
    started.append(timeElement(row.startedAt));
    timeline.append(textElement('dt', 'Started'), started);
    if (row.projectLabel) timeline.append(textElement('dt', 'Project'), textElement('dd', row.projectLabel));
    details.append(timeline);
    if (workers.length) details.append(workerPanel(branch));
    if (row.dismissibleAt <= Date.now()) {
      const remove = textElement('button', 'Remove this row', 'live-control');
      remove.type = 'button';
      remove.dataset.focusId = 'remove:' + key;
      remove.onclick = () => {
        liveFeedback.textContent = '';
        postMessage({ type: 'live:dismissSession', provider: row.provider, sessionId: row.sessionId,
          lastOccurredAt: row.last.occurredAt });
      };
      details.append(remove);
    }
    return details;
  }

  window.setInterval(() => {
    if (document.hidden || liveList.closest('[hidden]')) return;
    if (Date.now() >= nextDismissibleAt) renderLive();
    for (const elapsed of liveList.querySelectorAll<HTMLTimeElement>('time[data-running-since]')) {
      elapsed.textContent = durationLabel(Date.now() - Number(elapsed.dataset.runningSince));
    }
  }, 1000);

  function eventDetail(event: LiveRow['last']) {
    const detail = textElement('dd', `${eventName(event)} · `);
    detail.append(timeElement(event.occurredAt));
    return detail;
  }

  function eventName(event: AlertEvent | LiveRow['last']) {

    if (event.kind === 'relay.job') return relayJobLabel(event.status);
    if (event.kind === 'account.switched') {
      const action = event.reason === 'auto' ? 'Automatically switched' : 'Switched';
      const from = event.fromAccountLabel ? ` from “${event.fromAccountLabel}”` : '';
      return `${action}${from} to “${event.toAccountLabel}”`;
    }
    if (event.kind === 'quota.reset' || event.kind === 'quota.low') {
      const period = event.window === 'five-hour' ? '5-hour' : 'Weekly';
      const pool = event.pool && PROVIDER_CATALOG.antigravity.pools[event.pool];
      const window = pool ? `${pool} ${period}` : period;
      if (event.kind === 'quota.reset') return `${window} scheduled reset`;
      const remaining = Math.round((100 - event.usedPercent) * 10) / 10;
      return `${window} quota has ${remaining}% left`;
    }
    const source = event.sourceEvent?.toLowerCase();
    const sourceLabel = source && Object.hasOwn(eventNames, source) ? eventNames[source] : undefined;
    if (source?.startsWith('fleet') && sourceLabel) return sourceLabel;
    if (event.kind === 'agent.failed') return source === 'subagentstop' ? 'Subagent failed' : 'Turn failed';
    if (event.kind === 'agent.interrupted') return source === 'subagentstop' ? 'Subagent interrupted' : 'Turn interrupted';
    if (event.kind === 'agent.finished') return source === 'subagentstop' ? 'Subagent finished' : 'Turn finished';
    return sourceLabel ?? event.sourceEvent ?? 'Activity';
  }

  function showProviderActivity(element: HTMLElement, provider: LiveProvider) {
    const rows = sessions.filter(row => row.provider === provider);
    const active = rows.filter(row => row.status === 'active' || row.status === 'waiting').length;
    const name = providerDisplayName(provider);
    if (active) element.textContent = `${active} active ${name} ${active === 1 ? 'session' : 'sessions'}`;
    else if (rows[0]) element.textContent = `Last activity ${new Date(rows[0].last.occurredAt).toLocaleString()}`;
    else element.textContent = `Waiting for ${name} hook activity.`;
  }

  function renderHistory() {
    const selected = historyFilter.value;
    const records = history.filter(record => selected === 'all' || selected === record.category);
    if (!records.length) {
      patch(historyList, [selected === 'all' ? 'No alerts recorded.' : 'No alerts in this category.']);
      return;
    }
    const list = document.createElement('ul');
    list.className = 'alert-list';
    for (const record of records) {
      const { event } = record;
      const item = keyed(document.createElement('li'), record.id);
      const action = event.kind === 'agent.idle' ? 'Possible idle session' : eventName(event);
      const name = providerDisplayName(event.provider);
      const account = (event.kind === 'quota.reset' || event.kind === 'quota.low') && event.accountLabel ? ` (${event.accountLabel})` : '';
      item.append(textElement('strong', `${name}${account} · ${action}`));
      const meta = textElement('div', `${outcomeNames[record.delivery] ?? record.delivery} · `, 'muted');
      meta.append(timeElement(event.occurredAt));
      item.append(meta);
      list.append(item);
    }
    patch(historyList, [list]);
  }

  function showSettings(settings: AlertSettings) {
    settingsLoaded = true;
    for (const [name, value] of Object.entries(settings)) {
      const field = settingsForm.elements.namedItem(name);
      if (!(field instanceof HTMLInputElement) || changedSettings.has(name)) continue;
      if (typeof value === 'boolean') field.checked = value;
      else field.value = String(value);
    }
    saveButton.disabled = saving || changedSettings.size === 0;
  }

  function showAlertQuiet({ muted, snoozedUntil }: AlertQuietSettings) {
    const until = snoozedUntil === 'indefinite' ? 'resumed' :
      snoozedUntil ? new Date(snoozedUntil).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
    const placeholder = alertQuickControl.options[0];
    const toggleOption = alertQuickControl.options[1];
    if (placeholder) placeholder.textContent = until ? `Snoozed until ${until}` : muted ? 'Alerts muted' : 'Alerts';
    if (toggleOption) toggleOption.textContent = until ? 'End snooze' : muted ? 'Unmute alerts' : 'Mute alerts';
  }

  function updateLiveFilterButtons() {
    for (const button of liveFilter.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.provider === state.liveFilter));
    }
  }

  updateLiveFilterButtons();
  historyFilter.value = state.alertFilter;
  liveFilter.addEventListener('click', event => {
    const selected = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[data-provider]') : null;
    const provider = selected?.dataset.provider;
    if (provider !== 'all' && !isLiveProvider(provider)) return;
    state.selectLiveFilter(provider);
    liveFeedback.textContent = '';
    updateLiveFilterButtons();
    renderLive();
  });
  titleSettings.addEventListener('click', () => postMessage({ type: 'live:titleSettings' }));
  alertQuickControl.addEventListener('change', () => {
    const selection = alertQuickControl.value;
    if (!selection || alertQuickControl.disabled) return;
    alertQuickControl.value = '';
    alertQuickControl.disabled = true;
    alertQuickFeedback.textContent = '';
    if (selection === 'toggle') postMessage({ type: 'alerts:toggleSnooze' });
    else if (selection === 'indefinite') postMessage({ type: 'alerts:toggleSnooze', indefinite: true });
    else postMessage({ type: 'alerts:toggleSnooze', minutes: Number(selection) });
  });
  historyFilter.addEventListener('change', () => {
    if (isAlertFilter(historyFilter.value)) state.selectAlertFilter(historyFilter.value);
    renderHistory();
  });
  settingsForm.addEventListener('input', event => {
    if (!settingsLoaded || saving || !(event.target instanceof HTMLInputElement)) return;
    changedSettings.add(event.target.name);
    feedback.textContent = '';
    saveButton.disabled = false;
  });
  settingsForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!settingsLoaded || saving || changedSettings.size === 0 || !settingsForm.reportValidity()) return;
    const settings: Partial<AlertSettings> = {};
    for (const name of changedSettings) {
      const input = settingsForm.elements.namedItem(name);
      if (!(input instanceof HTMLInputElement)) continue;
      switch (name) {
        case 'minimumDurationSeconds':
          settings[name] = input.valueAsNumber;
          break;
        case 'desktopEnabled':
        case 'muted':
        case 'sound':
        case 'suppressWhenEditorFocused':
        case 'completion':
        case 'input':
        case 'failure':
        case 'quotaReset':
        case 'lowQuota':
        case 'autoSwitch':
        case 'relayJob':
          settings[name] = input.checked;
          break;
      }
    }
    saving = true;
    saveButton.disabled = true;
    for (const field of settingsForm.querySelectorAll('input')) field.disabled = true;
    postMessage({ type: 'alerts:saveSettings', settings });
  });

  function finishSaving() {
    saving = false;
    for (const field of settingsForm.querySelectorAll('input')) field.disabled = false;
  }

  function handleFeedback(message: UiFeedback<ActivityFeedbackScope>) {
    switch (message.scope) {
      case 'live':
      case 'live:dismissSession':
        liveFeedback.textContent = feedbackText(message);
        break;
      case 'alerts':
        historyFeedback.textContent = feedbackText(message);
        break;
      case 'alerts:settings':
        finishSaving();
        saveButton.disabled = false;
        feedback.textContent = feedbackText(message);
        break;
      case 'alerts:snooze':
        alertQuickControl.disabled = false;
        alertQuickFeedback.textContent = feedbackText(message);
        break;
    }
  }

  return {
    handle(message: ActivityMessage) {
      switch (message.type) {
        case 'live:update':
          liveFeedback.textContent = '';
          sessions = message.rows;
          liveTree = message.tree;
          activeCount = message.activeCount;
          renderLive();
          showProviderActivity(cursorActivity, 'cursor');
          showProviderActivity(kimiActivity, 'kimi');
          break;
        case 'live:clearTitles':
          sessions = sessions.map(({ displayTitle, ...row }) => row);
          renderLive();
          break;
        case 'alerts:update':
          historyFeedback.textContent = '';
          history = message.snapshot.history;
          showSettings(message.snapshot.settings);
          renderHistory();
          break;
        case 'alerts:settingsSaved':
          finishSaving();
          changedSettings.clear();
          showSettings(message.settings);
          feedback.textContent = 'Saved.';
          break;
        case 'alerts:quiet':
          showAlertQuiet(message.settings);
          break;
        case 'alerts:snoozeSaved':
          alertQuickControl.disabled = false;
          break;
        case 'ui:feedback':
          handleFeedback(message);
          break;
      }
    },
  };
}
