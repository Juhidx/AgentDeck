import { PROVIDER_CATALOG, type LiveProvider } from '../shared/providers.js';
import type { DurableJobSummary, McpAdapterStatus, RelayJobStatus, RelayQuiescence } from '../shared/relay.js';
import type { RelayAbandonResult, RelayApplyResult, RelayCancelResult, RelayJobsUpdate, RelayLogsResult, RelayReviewResult,
  RelayHealthUpdate, RelayRecoverResult, RelaySidebarJob, WebviewToExtension } from '../shared/rpc.js';
import { durationLabel, element, type PostMessage } from './dom.js';
import { keyed, patch } from './patch.js';

const statusNames: Record<RelayJobStatus, string> = {
  queued: 'Queued', running: 'Running', cancelling: 'Cancelling', completed: 'Completed',
  failed: 'Failed', timed_out: 'Timed out', runner_lost: 'Runner lost', cancelled: 'Cancelled',
};

const adapterStatuses: Record<McpAdapterStatus['state'], string> = {
  ready: 'Ready', degraded: 'Limited', unavailable: 'Unavailable',
};
const quotaPercent = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

const stoppedScopes: Record<Extract<RelayQuiescence, { state: 'verified_stopped' }>['scope'], string> = {
  job_object: 'Job Object empty', process_group: 'Process group stopped',
  not_launched: 'Worker did not launch', host_reboot: 'Host rebooted',
};

const reviewMessages: Record<RelayReviewResult['outcome'], string> = {
  opened: '', dismissed: '', unavailable: 'This Relay stage is no longer available for review.',
  failed: 'Could not open the Relay diff.',
  unsupported_content: 'The file is binary, uses an unsupported encoding, or exceeds the 512 KiB preview limit.',
  unchanged: 'There are no staged changes to review.',
};

const applyMessages: Record<RelayApplyResult['outcome'], string> = {
  applied: 'Relay changes applied.', dismissed: '', unavailable: 'This Relay stage is unavailable to apply.',
  failed: 'Could not apply the Relay stage.', unchanged: 'There are no staged changes to apply.',
  review_changed: 'The stage changed during confirmation. Review it again before applying.',
  drift_blocked: 'An original file or its parent directory changed after staging. Relay preserved the staged changes.',
  scope_rejected: 'The stage contains files outside its approved scope. Relay preserved the staged changes.',
  rolled_back: 'Relay could not apply all changes and rolled back the operation.',
  recovery_required: 'An interrupted apply must be recovered before continuing.',
};

const abandonMessages: Record<RelayAbandonResult['outcome'], string> = {
  abandoned: 'Relay stage abandoned and file claims released.',
  cleanup_pending: 'Relay stage abandoned and file claims released. Cleanup is pending.',
  dismissed: '', unavailable: 'This Relay stage is unavailable to abandon.', failed: 'Could not abandon the Relay stage.',
  already_applied: 'Relay preserved the recovery files for this applied stage.',
  recovery_required: 'An interrupted apply must be recovered before continuing.',
};

const logMessages: Record<RelayLogsResult['outcome'], string> = {
  opened: '', empty: 'This Relay job has no log output yet.',
  unavailable: 'This Relay job is unavailable to inspect.', failed: 'Could not open the Relay logs.',
};

const recoveryMessages: Record<RelayRecoverResult['outcome'], string> = {
  recovered: 'Relay job recovered.',
  blocked: 'Relay could not verify that the runner and worker stopped.',
  unavailable: 'This Relay job is unavailable to recover.',
  failed: 'Could not recover the Relay job.',
};

export class RelayPanel {
  private readonly feedback = element('relay-feedback', HTMLElement);
  private readonly liveFeedback = element('live-relay-feedback', HTMLElement);
  private readonly list = element('relay-jobs', HTMLElement);
  private readonly health = element('relay-health', HTMLElement);
  private readonly advisory = element('relay-quota-advisory', HTMLElement);
  private readonly advisoryList = element('relay-quota-list', HTMLElement);
  private readonly pending = new Map<string, HTMLElement>();
  private jobs: RelaySidebarJob[] = [];
  private durationTimer: number | undefined;
  private readonly onPageHide = () => this.stopDurationTimer();
  private readonly onPageShow = () => this.syncDurationTimer();
  private readonly onVisibilityChange = () => {
    if (document.hidden) this.stopDurationTimer();
    else this.syncDurationTimer();
  };

  constructor(private readonly post: PostMessage, openAccounts: () => void, private readonly refreshLiveActions: () => void) {
    element('relay-quota-accounts', HTMLButtonElement).addEventListener('click', openAccounts);
    window.addEventListener('pagehide', this.onPageHide);
    window.addEventListener('pageshow', this.onPageShow);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  dispose(): void {
    this.stopDurationTimer();
    window.removeEventListener('pagehide', this.onPageHide);
    window.removeEventListener('pageshow', this.onPageShow);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
  }

  private syncDurationTimer(): void {
    if (document.hidden || !this.jobs.some(job => isActive(job.status))) {
      this.stopDurationTimer();
      return;
    }
    this.durationTimer ??= window.setInterval(() => {
      if (document.hidden || this.list.closest('[hidden]')) return;
      const now = Date.now();
      for (const time of this.list.querySelectorAll<HTMLTimeElement>('time[data-relay-since]')) {
        updateDuration(time, now - Number(time.dataset.relaySince));
      }
    }, 1000);
  }

  private stopDurationTimer(): void {
    if (this.durationTimer !== undefined) window.clearInterval(this.durationTimer);
    this.durationTimer = undefined;
  }

  handle(message: RelayJobsUpdate | RelayHealthUpdate | RelayCancelResult | RelayRecoverResult | RelayReviewResult |
    RelayApplyResult | RelayAbandonResult | RelayLogsResult): void {
    if (message.type === 'relay:healthUpdate') {
      this.renderHealth(message);
      return;
    }
    if (message.type === 'relay:cancelResult') {
      this.finish(message.jobId, message.outcome === 'requested' ? 'Cancellation requested.' :
        message.outcome === 'failed' ? 'Could not request cancellation.' : 'This Relay job is no longer available to cancel.');
    } else if (message.type === 'relay:recoverResult') {
      this.finish(message.jobId, recoveryMessages[message.outcome]);
    } else if (message.type === 'relay:reviewResult') {
      this.finish(message.jobId, reviewMessages[message.outcome]);
    } else if (message.type === 'relay:applyResult') {
      this.finish(message.jobId, applyMessages[message.outcome]);
    } else if (message.type === 'relay:abandonResult') {
      this.finish(message.jobId, abandonMessages[message.outcome]);
    } else if (message.type === 'relay:logsResult') {
      this.finish(message.jobId, logMessages[message.outcome]);
    } else {
      const status = element('relay-status', HTMLElement);
      this.jobs = message.status === 'available' ? message.jobs : [];
      this.syncDurationTimer();
      const text = message.status === 'unavailable' ? 'Could not read local Relay jobs.' :
        this.jobs.length === 0 ? 'No recent Relay jobs.' : '';
      if (status.textContent !== text) status.textContent = text;
      status.hidden = !text;
    }
    this.render();
    this.refreshLiveActions();
  }

  private finish(jobId: string, message: string): void {
    const feedback = this.pending.get(jobId);
    if (feedback) feedback.textContent = message;
    this.pending.delete(jobId);
  }

  liveActions(jobId: string, provider: LiveProvider, sessionKey: string): HTMLElement | undefined {
    const job = this.jobs.find(candidate => candidate.jobId === jobId && candidate.provider === provider);
    if (job?.logsId || job?.cancelId) return this.jobActions(job, sessionKey);
  }

  private jobActions(job: RelaySidebarJob, sessionKey?: string): HTMLElement {
    const { logsId, cancelId } = job;
    const actions = document.createElement('div');
    actions.className = 'relay-actions';
    if (logsId) actions.append(this.actionButton(job, sessionKey ? 'Logs' : 'View Logs',
      { type: 'relay:logs', jobId: job.jobId, logsId }, sessionKey));
    if (cancelId) actions.append(this.actionButton(job, 'Cancel', { type: 'relay:cancel', jobId: job.jobId, cancelId }, sessionKey));
    return actions;
  }

  private renderHealth({ adapters, advisories }: RelayHealthUpdate): void {
    element('relay-health-loading', HTMLElement).hidden = true;
    patch(this.health, adapters.map(adapter => {
      const pill = keyed(document.createElement('li'), adapter.route);
      pill.dataset.health = adapter.state;
      const provider = PROVIDER_CATALOG[adapter.provider].shortName;
      const remaining = adapter.remainingPercent === undefined ? '' : ` · ${quotaPercent.format(adapter.remainingPercent)}% left`;
      pill.textContent = `${provider} · ${adapterStatuses[adapter.state]}${remaining}`;
      if (adapter.state !== 'unavailable') pill.title = adapter.supportsWrite ? 'Read and staged write' : 'Read only';
      return pill;
    }));
    if (!advisories.length && this.advisory.contains(document.activeElement)) element('tab-relay', HTMLButtonElement).focus();
    patch(this.advisoryList, advisories.map((entry, index) => {
      const row = keyed(document.createElement('li'), String(index));
      row.dataset.level = entry.level;
      const severity = entry.level === 'critical' ? 'Critical' : 'Warning';
      row.textContent = `${severity} · ${PROVIDER_CATALOG[entry.provider].shortName} · ${entry.accountLabel} · ` +
        `${entry.windowLabel} · ${quotaPercent.format(entry.usedPercent)}% used`;
      return row;
    }));
    this.advisory.hidden = advisories.length === 0;
  }

  private render(): void {
    const now = Date.now();
    patch(this.list, this.jobs.map(job => {
      const card = renderJob(job, now);
      const { recoverId, reviewId, logSizes } = job;
      const actions = this.jobActions(job);
      if (logSizes?.length) {
        const activity = document.createElement('p');
        activity.className = 'relay-log-activity';
        activity.textContent = logSizes.map(({ stream, bytes }) => `${stream} ${bytes.toLocaleString()} B`).join(' · ');
        card.append(activity);
      }
      if (recoverId) {
        actions.append(this.actionButton(job, 'Recover Job', { type: 'relay:recover', jobId: job.jobId, recoverId }));
      }
      if (reviewId) {
        if (job.quiescence?.state === 'verified_stopped' && job.quiescence.scope === 'job_object') {
          actions.append(this.actionButton(job, 'Review Diff', { type: 'relay:review', jobId: job.jobId, reviewId }));
          if (job.status !== 'runner_lost') {
            actions.append(this.actionButton(job, 'Apply Changes', { type: 'relay:apply', jobId: job.jobId, reviewId }));
          }
        }
        actions.append(this.actionButton(job, 'Abandon', { type: 'relay:abandon', jobId: job.jobId, reviewId }));
      }
      if (actions.childElementCount) card.append(actions);
      return card;
    }), id => {
      const jobId = id.slice(id.lastIndexOf('-') + 1);
      return [...this.list.querySelectorAll<HTMLButtonElement>('.relay-logs')]
        .find(button => button.dataset.focusId === `relay-logs-${jobId}`) ?? element('tab-relay', HTMLButtonElement);
    });
  }

  private actionButton(job: RelaySidebarJob, label: string,
    action: Extract<WebviewToExtension, { type: 'relay:cancel' | 'relay:recover' | 'relay:review' |
      'relay:apply' | 'relay:abandon' | 'relay:logs' }>, sessionKey?: string) {
    const button = document.createElement('button');
    button.type = 'button';
    const actionClass = action.type.replace(':', '-');
    button.className = `dashboard-button ${actionClass}`;
    button.dataset.focusId = sessionKey ? `${actionClass}:${sessionKey}` : `${actionClass}-${job.jobId}`;
    button.textContent = label;
    button.setAttribute('aria-label', `${label} for ${PROVIDER_CATALOG[job.provider].name} Relay job ${job.jobId}`);
    button.setAttribute('aria-disabled', String(this.pending.has(job.jobId)));
    button.onclick = () => {
      if (this.pending.has(job.jobId)) return;
      const feedback = sessionKey ? this.liveFeedback : this.feedback;
      this.pending.set(job.jobId, feedback);
      feedback.textContent = '';
      this.render();
      this.refreshLiveActions();
      this.post(action);
    };
    return button;
  }
}

function renderJob(job: DurableJobSummary, now: number): HTMLLIElement {
  const item = keyed(document.createElement('li'), job.jobId);
  item.className = 'session-card relay-job';
  const heading = document.createElement('strong');
  const provider = PROVIDER_CATALOG[job.provider].name;
  heading.textContent = job.parentProvider ? `${PROVIDER_CATALOG[job.parentProvider].name} → ${provider}` : provider;
  const status = document.createElement('span');
  status.className = 'badge';
  status.textContent = statusNames[job.status];
  item.append(heading, ' ', status);
  const { model, reasoningEffort } = job.requestedOverrides ?? {};
  if (model || reasoningEffort) {
    const overrides = document.createElement('span');
    overrides.className = 'badge relay-overrides';
    const label = [model, reasoningEffort].filter(Boolean).join(' · ');
    overrides.textContent = label;
    overrides.title = `Requested model and reasoning overrides: ${label}`;
    item.append(' ', overrides);
  }
  if (job.workdirLabel) {
    const workspace = document.createElement('p');
    workspace.textContent = job.workdirLabel;
    item.append(workspace);
  }

  const details = document.createElement('dl');
  const active = isActive(job.status);
  appendTime(details, 'Started', job.startedAt);
  if (job.lastHeartbeatAt) {
    if (active) appendDuration(details, 'Heartbeat age', job.lastHeartbeatAt, now, true);
    else appendTime(details, 'Last heartbeat', job.lastHeartbeatAt);
  }
  if (active) appendDuration(details, 'Elapsed', job.startedAt, now, true);
  else if (job.finishedAt) appendDuration(details, 'Elapsed', job.startedAt, Date.parse(job.finishedAt), false);
  if (job.finishedAt) appendTime(details, 'Finished', job.finishedAt);
  if (job.timeoutSeconds !== undefined) {
    appendDetail(details, 'Timeout', job.timeoutSeconds === 0 ? 'No timeout' : `${job.timeoutSeconds} s`);
  }
  if (job.supervisor) appendDetail(details, 'Supervisor', job.supervisor === 'windows-job-object' ? 'Windows Job Object' : 'Process group');
  if (job.quiescence) {
    const report = job.quiescence;
    const label = report.state === 'verified_stopped' ? stoppedScopes[report.scope] :
      report.state === 'active' ? 'Worker active' : 'Worker exit unverified';
    appendDetail(details, 'Recorded worker state', label);
  }
  item.append(details);
  return item;
}

function isActive(status: RelayJobStatus): boolean {
  return status === 'queued' || status === 'running' || status === 'cancelling';
}

function appendDuration(list: HTMLDListElement, label: string, since: string, end: number, live: boolean): void {
  const start = Date.parse(since);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return;
  const time = document.createElement('time');
  if (live) time.dataset.relaySince = String(start);
  updateDuration(time, end - start);
  appendDetail(list, label, time);
}

function updateDuration(time: HTMLTimeElement, milliseconds: number): void {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const dateTime = `PT${seconds}S`;
  if (time.dateTime !== dateTime) time.dateTime = dateTime;
  const label = durationLabel(milliseconds);
  if (time.textContent !== label) time.textContent = label;
}

function appendTime(list: HTMLDListElement, label: string, timestamp: string) {
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return;
  const time = document.createElement('time');
  time.dateTime = timestamp;
  time.textContent = new Date(parsed).toLocaleString();
  appendDetail(list, label, time);
}

function appendDetail(list: HTMLDListElement, label: string, value: string | HTMLElement) {
  const term = document.createElement('dt');
  term.textContent = label;
  const description = document.createElement('dd');
  description.append(value);
  list.append(term, description);
}
