import { isLiveProvider, PROVIDER_CATALOG, type LiveProvider } from '../shared/providers.js';
import type { AlertEvent, AlertQuietSettings, AlertRecord } from '../shared/alerts.js';
import { relayJobLabel } from '../shared/relay.js';
import type { LiveTreeNode } from '../shared/live-tree.js';
import type { ActivityFeedbackScope, ActivityMessage, HookCardsUpdate, LiveRow, UiFeedback } from '../shared/rpc.js';
import type { SessionStatus } from '../shared/sessions.js';
import { AlertSettingsForm } from './alert-settings.js';
import { createProviderBadge, durationLabel, element, feedbackText, type PostMessage } from './dom.js';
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

const workerOrigins = { relay: 'MCP Relay', subagent: 'Subagent', swarm: 'Swarm' } as const;
const statusNames = {
  ready: 'Ready', active: 'Active', waiting: 'Needs input', finished: 'Finished',
  failed: 'Failed', interrupted: 'Interrupted', ended: 'Ended',
} as const;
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
  disabled: 'Desktop alerts off', muted: 'Muted', focused: 'VS Code was focused', filtered: 'Category turned off',
  'short-turn': 'Below minimum duration',
  queued: 'Queued', sending: 'Sending', sent: 'Sent to desktop', failed: 'Desktop delivery failed',
} as const;
const terminalStatuses = new Set<SessionStatus>(['finished', 'failed', 'interrupted', 'ended']);

function providerDisplayName(provider: LiveProvider): string {
  return PROVIDER_CATALOG[provider].name;
}

function textElement<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.textContent = text;
  if (className) el.className = className;
  return el;
}

function timeElement(value: string): HTMLTimeElement {
  const time = new Date(value);
  const el = textElement('time', time.toLocaleString());
  el.dateTime = value;
  return el;
}

function isWorking(row: LiveRow): boolean {
  return row.status === 'active' || row.status === 'waiting';
}

function countsLabel(summary: WorkerSummary): string {
  return (['running', 'waiting', 'ready', 'done', 'failed'] as const)
    .filter(status => summary[status]).map(status => `${summary[status]} ${status}`).join(' · ');
}

function activityAge(timestamp: number, now: number): string {
  return `${durationLabel(now - timestamp)} ago`;
}

function shortTime(value: string): string {
  return new Date(value).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function providerPill(provider: LiveProvider, count = 1): HTMLSpanElement {
  const monogram = PROVIDER_CATALOG[provider].monogram;
  const pill = textElement('span', count > 1 ? `${monogram} ×${count}` : monogram, 'provider-pill');
  pill.title = providerDisplayName(provider);
  return pill;
}

function eventName(event: AlertEvent | LiveRow['last']): string {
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

function alertAction(event: AlertEvent): string {
  if (event.kind === 'agent.idle') return 'Possible idle session (inferred)';
  if (event.kind === 'agent.needsInput' && !event.sourceEvent) return 'Waiting for input';
  return eventName(event);
}

function eventDetail(event: LiveRow['last']): HTMLElement {
  const detail = textElement('dd', `${eventName(event)} · `);
  detail.append(timeElement(event.occurredAt));
  return detail;
}

function summarizeWorkers(workers: LiveBranch[]): WorkerSummary {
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

function workerPreview(summary: WorkerSummary): HTMLSpanElement {
  const strip = textElement('span', '↳', 'worker-preview');
  strip.append(textElement('strong', countsLabel(summary)));
  for (const [provider, count] of summary.providers) strip.append(providerPill(provider, count));
  if (summary.latest) strip.append(textElement('span', eventName(summary.latest), 'worker-action'));
  return strip;
}

function sessionHeading(row: LiveRow, label: string, shortId: string): HTMLElement {
  const heading = document.createElement('span');
  heading.className = 'session-heading';
  const name = row.displayTitle || row.projectLabel || shortId;
  const title = textElement('strong', name, 'session-title');
  title.title = name;
  const status = textElement('span', statusNames[row.status], 'session-status');
  status.dataset.status = row.status;
  if (row.status === 'active') {
    const occurredAt = row.last.occurredAt;
    const activityAt = row.heartbeatAt && Date.parse(row.heartbeatAt) > Date.parse(occurredAt) ? row.heartbeatAt : occurredAt;
    const timestamp = Date.parse(activityAt);
    if (Number.isFinite(timestamp)) {
      const age = textElement('time', activityAge(timestamp, Date.now()));
      age.dateTime = activityAt;
      age.title = `Last activity ${new Date(timestamp).toLocaleString()}`;
      age.dataset.activityAt = String(timestamp);
      status.append(' · ', age);
    }
  }
  heading.append(createProviderBadge(row.provider, label), title, status);
  return heading;
}

/**
 * OOP webview controller managing the Live sessions tree, hook-provider status cards,
 * alert settings/history list, and bottom alert status/snooze strip.
 */
export class ActivityViewController {
  #liveList = element('live-sessions', HTMLElement);
  #liveFeedback = element('live-feedback', HTMLElement);
  #liveFilter = element('live-filter', HTMLElement);
  #liveCount = element('live-count', HTMLElement);
  #hookCards = (['cursor', 'kimi'] as const).map(provider => ({
    provider,
    status: element(`${provider}-activity`, HTMLElement),
    setup: element(`${provider}-hook-setup`, HTMLButtonElement),
  }));
  #hookSetupFeedback = element('hook-setup-feedback', HTMLElement);
  #historyList = element('alert-history', HTMLElement);
  #historyFeedback = element('alert-history-feedback', HTMLElement);
  #historyFilter = element('alert-filter', HTMLSelectElement);
  #historyProviderFilter = element('alert-provider-filter', HTMLSelectElement);
  #alertSettings: AlertSettingsForm;
  #alertQuickControl = element('alert-quick-control', HTMLSelectElement);
  #alertQuickFeedback = element('alert-quick-feedback', HTMLElement);
  #alertStripSummary = element('alert-strip-summary', HTMLButtonElement);
  #alertStripToggle = element('alert-strip-toggle', HTMLButtonElement);
  #titleSettings = element('title-settings', HTMLElement);

  #hookStatuses: HookCardsUpdate['providers'] | undefined;
  #alertQuiet: AlertQuietSettings | undefined;
  #alertStrip: Extract<ActivityMessage, { type: 'alerts:strip' }> | undefined;
  #sessions: LiveRow[] = [];
  #liveTree: LiveTreeNode[] = [];
  #activeCount = 0;
  #history: AlertRecord[] = [];
  #nextDismissibleAt = Infinity;
  #liveTimer: number | undefined;

  constructor(
    private readonly postMessage: PostMessage,
    private readonly state: DashboardState,
    private readonly relayActions: (jobId: string, provider: LiveProvider, sessionKey: string) => HTMLElement | undefined,
  ) {
    this.#alertSettings = new AlertSettingsForm(postMessage);
    for (const { setup } of this.#hookCards) {
      setup.addEventListener('click', () => {
        this.#hookSetupFeedback.textContent = '';
        this.postMessage({ type: 'ui:openHookSetup' });
      });
    }

    this.#updateLiveFilterButtons();
    this.#historyFilter.value = this.state.alertFilter;
    this.#historyProviderFilter.value = this.state.alertProviderFilter;

    this.#liveFilter.addEventListener('click', event => {
      const selected = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[data-provider]') : null;
      const provider = selected?.dataset.provider;
      if (provider !== 'all' && !isLiveProvider(provider)) return;
      this.state.selectLiveFilter(provider);
      this.#liveFeedback.textContent = '';
      this.#updateLiveFilterButtons();
      this.#renderLive();
    });
    this.#titleSettings.addEventListener('click', () => this.postMessage({ type: 'live:titleSettings' }));
    this.#alertQuickControl.addEventListener('change', () => this.#requestAlertQuietChange(this.#alertQuickControl.value));
    this.#alertStripToggle.addEventListener('click', () => this.#requestAlertQuietChange('toggle'));
    this.#historyFilter.addEventListener('change', () => {
      if (isAlertFilter(this.#historyFilter.value)) this.state.selectAlertFilter(this.#historyFilter.value);
      this.#renderHistory();
    });
    this.#historyProviderFilter.addEventListener('change', () => {
      const provider = this.#historyProviderFilter.value;
      if (provider === 'all' || isLiveProvider(provider)) this.state.selectAlertProviderFilter(provider);
      this.#renderHistory();
    });

    this.#liveTimer = window.setInterval(() => this.#tickLiveTimers(), 1000);
  }

  dispose(): void {
    if (this.#liveTimer !== undefined) {
      window.clearInterval(this.#liveTimer);
      this.#liveTimer = undefined;
    }
  }

  refreshRelayActions(): void {
    if (this.state.tab === 'live') this.#renderLive();
  }

  handle(message: ActivityMessage | HookCardsUpdate | UiFeedback<'hookSetup'>): void {
    switch (message.type) {
      case 'quotas:hookStatus':
        this.#hookStatuses = message.providers;
        this.#showHookCards();
        break;
      case 'live:update':
        this.#liveFeedback.textContent = '';
        this.#sessions = message.rows;
        this.#liveTree = message.tree;
        this.#activeCount = message.activeCount;
        this.#renderLive();
        this.#showHookCards();
        break;
      case 'live:clearTitles':
        this.#sessions = this.#sessions.map(({ displayTitle, ...row }) => row);
        this.#renderLive();
        break;
      case 'alerts:update':
        this.#historyFeedback.textContent = '';
        this.#history = message.snapshot.history;
        this.#alertSettings.update(message.snapshot.settings);
        this.#renderHistory();
        break;
      case 'alerts:settingsResult':
        this.#alertSettings.handle(message);
        break;
      case 'alerts:strip':
        this.#alertStrip = message;
        this.#renderAlertStrip();
        break;
      case 'alerts:quiet':
        this.#alertQuiet = message.settings;
        this.#renderAlertStrip();
        break;
      case 'alerts:snoozeSaved':
        this.#setAlertQuickPending(false);
        break;
      case 'ui:feedback':
        if (message.scope === 'hookSetup') this.#hookSetupFeedback.textContent = feedbackText(message);
        else this.#handleFeedback(message);
        break;
    }
  }

  #tickLiveTimers(): void {
    if (document.hidden || this.#liveList.closest('[hidden]')) return;
    const now = Date.now();
    if (now >= this.#nextDismissibleAt) this.#renderLive();
    for (const age of this.#liveList.querySelectorAll<HTMLTimeElement>('time[data-activity-at]')) {
      const label = activityAge(Number(age.dataset.activityAt), now);
      if (age.textContent !== label) age.textContent = label;
    }
    for (const elapsed of this.#liveList.querySelectorAll<HTMLTimeElement>('time[data-running-since]')) {
      elapsed.textContent = durationLabel(now - Number(elapsed.dataset.runningSince));
    }
  }

  #renderLive(): void {
    const selectedProvider = this.state.liveFilter;
    const rows = new Map(this.#sessions.map(row => [row.provider + ':' + row.sessionId, row]));
    const visibleBranch = (node: LiveTreeNode, includeChildren = selectedProvider === 'all'): LiveBranch | undefined => {
      const row = rows.get(node.key);
      if (!row) return;
      const matches = includeChildren || row.provider === selectedProvider;
      const workers = node.children.map(child => visibleBranch(child, matches)).filter(branch => branch !== undefined);
      if (matches || workers.length) return { ...node, row, workers, summary: summarizeWorkers(workers) };
    };
    const roots = this.#liveTree.map(node => visibleBranch(node)).filter(branch => branch !== undefined);
    const now = Date.now();
    this.#nextDismissibleAt = this.#sessions.reduce((next, row) => row.dismissibleAt > now ? Math.min(next, row.dismissibleAt) : next, Infinity);

    this.#liveCount.hidden = this.#activeCount === 0;
    this.#liveCount.textContent = String(this.#activeCount);
    this.#liveCount.setAttribute('aria-label', `${this.#activeCount} active or waiting sessions`);
    const empty = selectedProvider === 'all' ? 'No recent agent or job activity.' : 'No recent activity for this provider.';
    patch(this.#liveList, roots.length ? [this.#sessionList(roots)] : [empty], id => {
      const summaries = [...this.#liveList.querySelectorAll<HTMLElement>('summary[data-focus-id]')];
      const key = id.replace(/^(?:summary:(?:workers:|completed:)?|remove:|relay-(?:logs|cancel):)/, '');
      const workers = id.startsWith('summary:completed:') &&
        summaries.find(control => control.dataset.focusId === 'summary:workers:' + key);
      const summary = workers || summaries.find(control => control.dataset.focusId === 'summary:' + key);
      return summary ?? this.#liveFilter.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    });
  }

  #sessionList(branches: LiveBranch[], nested = false): HTMLUListElement {
    const list = document.createElement('ul');
    list.className = 'session-list';
    for (const branch of branches) {
      const entry = keyed(document.createElement('li'), branch.key);
      entry.append(this.#sessionCard(branch, nested));
      const { relayJobId, provider } = branch.row;
      if (relayJobId) {
        const actions = this.relayActions(relayJobId, provider, branch.key);
        if (actions) entry.append(actions);
      }
      list.append(entry);
    }
    return list;
  }

  #disclosure(key: string, defaultOpen: boolean, className: string): HTMLDetailsElement {
    const details = keyed(document.createElement('details'), key);
    details.className = className;
    details.open = this.state.isOpen(key, defaultOpen);
    details.dataset.disclosure = key;
    return details;
  }

  #workerPanel({ key, workers, summary }: LiveBranch): HTMLDetailsElement {
    const group = this.#disclosure(`workers:${key}`, true, 'worker-group');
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
    box.append(this.#sessionList(sorted.slice(0, sorted.length - folded.length), true));
    if (folded.length) {
      const more = this.#disclosure(`completed:${key}`, false, 'completed-workers');
      const moreHeading = textElement('summary', `Show ${folded.length} more completed`);
      moreHeading.dataset.focusId = 'summary:completed:' + key;
      more.append(moreHeading, this.#sessionList(folded, true));
      box.append(more);
    }
    group.append(box);
    return group;
  }

  #sessionCard(branch: LiveBranch, nested: boolean): HTMLDetailsElement {
    const { row, key, workers, summary: workerCounts, viaProvider } = branch;
    const details = this.#disclosure(`session:${key}`, false, nested ? 'session-card worker-card' : 'session-card live-session-card');
    details.dataset.session = key;
    details.dataset.status = row.status;
    const summary = document.createElement('summary');
    summary.dataset.focusId = 'summary:' + key;
    const provider = providerDisplayName(row.provider);
    const isJob = row.source === 'fleet' || row.source === 'shell';
    const shortId = (isJob && row.sessionId.startsWith('fleet:') ? row.sessionId.slice(6) : row.sessionId).slice(0, 12);
    const label = row.relayJobId || isJob ? `${provider} job` : row.origin === 'swarm' ? `${provider} worker` :
      row.parentSessionId || row.isSubagent ? `${provider} subagent` : provider;
    if (nested) {
      summary.append(providerPill(row.provider), textElement('strong', label));
      const name = row.displayTitle || row.projectLabel;
      if (name) {
        const title = textElement('span', name, 'session-title');
        title.title = name;
        summary.append(title);
      }
      const status = textElement('span', row.status === 'active' ? 'Running' : statusNames[row.status], 'session-status');
      status.dataset.status = row.status;
      summary.append(status);
      const origin = (row.origin && workerOrigins[row.origin]) ?? (row.relayJobId ? workerOrigins.relay :
        row.parentSessionId || row.isSubagent ? workerOrigins.subagent : undefined);
      if (origin) summary.append(textElement('span', origin, 'worker-tag'));
      if (viaProvider) summary.append(textElement('span', `via ${providerDisplayName(viaProvider)}`, 'worker-tag'));
      const end = terminalStatuses.has(row.status) ? Date.parse(row.last.occurredAt) : Date.now();
      const started = Date.parse(row.startedAt);
      const elapsed = textElement('time', durationLabel(end - started), 'worker-elapsed');
      if (isWorking(row) && Number.isFinite(started)) elapsed.dataset.runningSince = String(started);
      summary.append(elapsed, textElement('span', eventName(row.last), 'worker-action'));
    } else summary.append(sessionHeading(row, label, shortId));

    const badges = document.createElement('span');
    badges.className = 'session-badges';
    if (row.detachedFromParent) {
      const parent = row.parentProvider ?? row.provider;
      badges.append(textElement('span', `Detached from ${providerDisplayName(parent)}`, 'session-badge'));
    }
    const contextText = formatLiveContext(row);
    if (contextText) {
      const context = textElement('span', contextText, 'session-badge');
      context.title = 'Context window used';
      badges.append(context);
    }
    if (row.accountLabel) {
      const account = textElement('span', row.accountLabel, 'session-badge');
      account.title = `Account ${row.accountLabel}`;
      badges.append(account);
    }
    if (badges.childElementCount) summary.append(badges);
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
    const id = textElement('code', shortId, 'session-id');
    id.title = row.sessionId;
    const identity = document.createElement('dd');
    identity.append(id);
    timeline.append(textElement('dt', isJob ? 'Job ID' : 'Session ID'), identity);
    details.append(timeline);
    if (workers.length) details.append(this.#workerPanel(branch));
    if (row.dismissibleAt <= Date.now()) {
      const remove = textElement('button', 'Remove this row', 'live-control');
      remove.type = 'button';
      remove.dataset.focusId = 'remove:' + key;
      remove.onclick = () => {
        this.#liveFeedback.textContent = '';
        this.postMessage({
          type: 'live:dismissSession', provider: row.provider, sessionId: row.sessionId,
          lastOccurredAt: row.last.occurredAt,
        });
      };
      details.append(remove);
    }
    return details;
  }

  #showHookCards(): void {
    for (const { provider, status, setup } of this.#hookCards) {
      const rows = this.#sessions.filter(row => row.provider === provider);
      const active = rows.filter(row => row.status === 'active' || row.status === 'waiting').length;
      const sessionText = active ? `${active} active ${active === 1 ? 'session' : 'sessions'} · ` : '';
      const registration = this.#hookStatuses?.[provider];
      const label = {
        configured: active ? 'Hooks OK' : 'Ready · Hooks OK',
        'needs-setup': 'User hooks not configured',
        unreadable: 'Could not check user hooks',
        'runtime-unavailable': 'Companion runtime unavailable',
      };
      status.textContent = sessionText + (registration ? label[registration] : 'Checking user hooks…');
      if (rows[0]) status.title = `Last activity ${new Date(rows[0].last.occurredAt).toLocaleString()}`;
      else status.removeAttribute('title');
      setup.hidden = registration === undefined || registration === 'configured';
    }
  }

  #renderHistory(): void {
    const category = this.state.alertFilter;
    const provider = this.state.alertProviderFilter;
    const records = this.#history.filter(record => (category === 'all' || category === record.category) &&
      (provider === 'all' || provider === record.event.provider));
    if (!records.length) {
      patch(this.#historyList, [category === 'all' && provider === 'all' ? 'No alerts recorded.' : 'No alerts match these filters.']);
      return;
    }
    const list = document.createElement('ul');
    list.className = 'alert-list';
    for (const record of records) {
      const { event } = record;
      const item = keyed(document.createElement('li'), record.id);
      const action = alertAction(event);
      const name = providerDisplayName(event.provider);
      const account = (event.kind === 'quota.reset' || event.kind === 'quota.low') && event.accountLabel ? ` (${event.accountLabel})` : '';
      item.append(textElement('strong', `${name}${account} · ${action}`));
      const meta = textElement('div', `${outcomeNames[record.delivery] ?? record.delivery} · `, 'muted');
      meta.append(timeElement(event.occurredAt));
      item.append(meta);
      list.append(item);
    }
    patch(this.#historyList, [list]);
  }

  #renderAlertStrip(): void {
    if (!this.#alertQuiet) return;
    const { muted, snoozedUntil } = this.#alertQuiet;
    const until = snoozedUntil === 'indefinite' ? 'resumed' : snoozedUntil ? shortTime(snoozedUntil) : '';
    const placeholder = this.#alertQuickControl.options[0];
    const toggleOption = this.#alertQuickControl.options[1];
    const quietLabel = until ? `Snoozed until ${until}` : muted ? 'Alerts muted' : '';
    const action = until ? 'End snooze' : muted ? 'Unmute alerts' : 'Mute alerts';
    if (placeholder) placeholder.textContent = quietLabel || 'Alerts';
    if (toggleOption) toggleOption.textContent = action;
    this.#alertStripToggle.textContent = action;
    this.#alertStripToggle.disabled = false;
    if (!this.#alertStrip) return;
    const { desktopEnabled, sound, latest } = this.#alertStrip;
    const soundStatus = sound ? 'Sound on' : 'Sound off';
    const status = quietLabel || (desktopEnabled ? soundStatus : 'Desktop alerts off');
    let text = status;
    if (latest) {
      const provider = providerDisplayName(latest.provider);
      const latestAction = latest.kind === 'account.switched' ? 'Account switched' : alertAction(latest);
      text += ` · Last: ${provider} · ${latestAction} (${shortTime(latest.occurredAt)})`;
    }
    this.#alertStripSummary.textContent = text;
    this.#alertStripSummary.setAttribute('aria-label', `Open Alerts. ${text}`);
    this.#alertStripSummary.title = text;
  }

  #setAlertQuickPending(pending: boolean): void {
    this.#alertQuickControl.disabled = pending;
    this.#alertStripToggle.setAttribute('aria-disabled', String(pending));
    if (pending) this.#alertStripToggle.setAttribute('aria-busy', 'true');
    else this.#alertStripToggle.removeAttribute('aria-busy');
  }

  #requestAlertQuietChange(selection: string): void {
    if (!selection || this.#alertQuickControl.disabled) return;
    this.#alertQuickControl.value = '';
    this.#setAlertQuickPending(true);
    this.#alertQuickFeedback.textContent = '';
    if (selection === 'toggle') this.postMessage({ type: 'alerts:toggleSnooze' });
    else if (selection === 'indefinite') this.postMessage({ type: 'alerts:toggleSnooze', indefinite: true });
    else this.postMessage({ type: 'alerts:toggleSnooze', minutes: Number(selection) });
  }

  #updateLiveFilterButtons(): void {
    for (const button of this.#liveFilter.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.provider === this.state.liveFilter));
    }
  }

  #handleFeedback(message: UiFeedback<ActivityFeedbackScope>): void {
    switch (message.scope) {
      case 'live':
      case 'live:dismissSession':
        this.#liveFeedback.textContent = feedbackText(message);
        break;
      case 'alerts':
        this.#historyFeedback.textContent = feedbackText(message);
        break;
      case 'alerts:snooze':
        this.#setAlertQuickPending(false);
        this.#alertQuickFeedback.textContent = feedbackText(message);
        break;
    }
  }
}

export function createActivityPanel(
  postMessage: PostMessage,
  state: DashboardState,
  relayActions: (jobId: string, provider: LiveProvider, sessionKey: string) => HTMLElement | undefined,
): ActivityViewController {
  return new ActivityViewController(postMessage, state, relayActions);
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (tokens >= 1_000) {
    const thousands = tokens / 1_000;
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(Math.round(tokens));
}

function formatLiveContext(row: LiveRow): string | undefined {
  if (row.contextUsedTokens !== undefined && row.contextWindowTokens !== undefined && row.contextWindowTokens > 0) {
    return `Ctx ${formatCompactTokens(row.contextUsedTokens)} / ${formatCompactTokens(row.contextWindowTokens)}`;
  }
  if (row.contextUsedTokens !== undefined) {
    return `Ctx ${formatCompactTokens(row.contextUsedTokens)}`;
  }
  if (row.contextPercent !== undefined) {
    return `Ctx ${Math.round(row.contextPercent)}%`;
  }
  return undefined;
}
