import { isLiveProvider, PROVIDER_CATALOG, type LiveProvider } from '../shared/providers.js';
import type { LiveTreeNode } from '../shared/live-tree.js';
import type { ActivityMessage, HookCardsUpdate, LiveRow, UiFeedback } from '../shared/rpc.js';
import type { SessionStatus } from '../shared/sessions.js';
import { eventName, providerDisplayName, textElement, timeElement } from './activity-format.js';
import { createProviderBadge, durationLabel, element, feedbackText, formatCompactTokens, type PostMessage } from './dom.js';
import { keyed, patch } from './patch.js';
import type { DashboardState } from './state.js';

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
const terminalStatuses = new Set<SessionStatus>(['finished', 'failed', 'interrupted', 'ended']);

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

function providerPill(provider: LiveProvider, count = 1): HTMLSpanElement {
  const monogram = PROVIDER_CATALOG[provider].monogram;
  const pill = textElement('span', count > 1 ? `${monogram} ×${count}` : monogram, 'provider-pill');
  pill.title = providerDisplayName(provider);
  return pill;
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

/**
 * Live sessions tree, hook-provider cards, and elapsed-time ticker for the sidebar Live tab.
 */
export class LiveSessionsView {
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
  #titleSettings = element('title-settings', HTMLElement);

  #hookStatuses: HookCardsUpdate['providers'] | undefined;
  #sessions: LiveRow[] = [];
  #liveTree: LiveTreeNode[] = [];
  #activeCount = 0;
  #nextDismissibleAt = Infinity;
  #liveTimer: number | undefined;
  #dismissTimer: number | undefined;
  readonly #onPageHide = () => this.#stopLiveTimer();
  readonly #onPageShow = () => this.#syncLiveTimer();
  readonly #onVisibilityChange = () => {
    if (document.hidden) {
      this.#stopLiveTimer();
    } else {
      this.#syncLiveTimer();
      this.#tickLiveTimers();
    }
  };

  constructor(
    private readonly postMessage: PostMessage,
    private readonly state: DashboardState,
    private readonly relayActions: (jobId: string, provider: LiveProvider, sessionKey: string) => HTMLElement | undefined,
  ) {
    for (const { setup } of this.#hookCards) {
      setup.addEventListener('click', () => {
        this.#hookSetupFeedback.textContent = '';
        this.postMessage({ type: 'ui:openHookSetup' });
      });
    }

    this.#updateLiveFilterButtons();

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

    window.addEventListener('pagehide', this.#onPageHide);
    window.addEventListener('pageshow', this.#onPageShow);
    document.addEventListener('visibilitychange', this.#onVisibilityChange);
  }

  dispose(): void {
    this.#stopLiveTimer();
    window.removeEventListener('pagehide', this.#onPageHide);
    window.removeEventListener('pageshow', this.#onPageShow);
    document.removeEventListener('visibilitychange', this.#onVisibilityChange);
  }

  #syncLiveTimer(): void {
    if (document.hidden) {
      this.#stopLiveTimer();
      return;
    }
    if (this.#sessions.some(isWorking)) {
      this.#stopDismissTimer();
      this.#liveTimer ??= window.setInterval(() => this.#tickLiveTimers(), 1000);
      return;
    }
    this.#stopIntervalTimer();
    if (Number.isFinite(this.#nextDismissibleAt)) {
      this.#stopDismissTimer();
      const delayMs = Math.max(0, Math.min(2_147_483_647, this.#nextDismissibleAt - Date.now()));
      this.#dismissTimer = window.setTimeout(() => {
        this.#dismissTimer = undefined;
        if (!document.hidden) this.#renderLive();
      }, delayMs);
    } else {
      this.#stopDismissTimer();
    }
  }

  #stopIntervalTimer(): void {
    if (this.#liveTimer !== undefined) {
      window.clearInterval(this.#liveTimer);
      this.#liveTimer = undefined;
    }
  }

  #stopDismissTimer(): void {
    if (this.#dismissTimer !== undefined) {
      window.clearTimeout(this.#dismissTimer);
      this.#dismissTimer = undefined;
    }
  }

  #stopLiveTimer(): void {
    this.#stopIntervalTimer();
    this.#stopDismissTimer();
  }

  refreshRelayActions(): void {
    if (this.state.tab === 'live') this.#renderLive();
  }

  updateHookStatus(providers: HookCardsUpdate['providers']): void {
    this.#hookStatuses = providers;
    this.#showHookCards();
  }

  updateLive(message: Extract<ActivityMessage, { type: 'live:update' }>): void {
    this.#liveFeedback.textContent = '';
    this.#sessions = message.rows;
    this.#liveTree = message.tree;
    this.#activeCount = message.activeCount;
    this.#renderLive();
    this.#showHookCards();
  }

  clearTitles(): void {
    this.#sessions = this.#sessions.map(({ displayTitle, ...row }) => row);
    this.#renderLive();
  }

  showHookSetupFeedback(message: UiFeedback<'hookSetup'>): void {
    this.#hookSetupFeedback.textContent = feedbackText(message);
  }

  showLiveFeedback(message: UiFeedback<'live' | 'live:dismissSession'>): void {
    this.#liveFeedback.textContent = feedbackText(message);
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
    this.#syncLiveTimer();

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

  #updateLiveFilterButtons(): void {
    for (const button of this.#liveFilter.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.provider === this.state.liveFilter));
    }
  }
}
