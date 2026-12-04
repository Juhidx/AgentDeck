import { PROVIDER_CATALOG } from '../shared/providers.js';
import type { DurableJobSummary, RelayJobStatus, RelayQuiescence } from '../shared/relay.js';
import type { RelayCancelResult, RelayJobsUpdate, RelaySidebarJob } from '../shared/rpc.js';
import { element, type PostMessage } from './dom.js';
import { keyed, patch } from './patch.js';

const statusNames: Record<RelayJobStatus, string> = {
  queued: 'Queued', running: 'Running', cancelling: 'Cancelling', completed: 'Completed',
  failed: 'Failed', timed_out: 'Timed out', runner_lost: 'Runner lost', cancelled: 'Cancelled',
};

const stoppedScopes: Record<Extract<RelayQuiescence, { state: 'verified_stopped' }>['scope'], string> = {
  job_object: 'Job Object empty', process_group: 'Process group stopped',
  not_launched: 'Worker did not launch', host_reboot: 'Host rebooted',
};

export class RelayPanel {
  private readonly feedback = element('relay-feedback', HTMLElement);
  private readonly pending = new Set<string>();
  private jobs: RelaySidebarJob[] = [];

  constructor(private readonly post: PostMessage) {}

  handle(message: RelayJobsUpdate | RelayCancelResult): void {
    if (message.type === 'relay:cancelResult') {
      if (!this.pending.delete(message.jobId)) return;
      this.feedback.textContent = message.outcome === 'requested' ? 'Cancellation requested.' :
        message.outcome === 'failed' ? 'Could not request cancellation.' : 'This Relay job is no longer available to cancel.';
    } else {
      const status = element('relay-status', HTMLElement);
      this.jobs = message.status === 'available' ? message.jobs : [];
      const text = message.status === 'unavailable' ? 'Could not read local Relay jobs.' :
        this.jobs.length === 0 ? 'No recent Relay jobs.' : '';
      if (status.textContent !== text) status.textContent = text;
      status.hidden = !text;
    }
    this.render();
  }

  private render(): void {
    patch(element('relay-jobs', HTMLElement), this.jobs.map(job => {
      const card = renderJob(job);
      const { cancelId } = job;
      if (cancelId) {
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'relay-cancel';
        cancel.dataset.focusId = `relay-cancel-${job.jobId}`;
        cancel.textContent = 'Cancel';
        cancel.setAttribute('aria-label', `Cancel ${PROVIDER_CATALOG[job.provider].name} Relay job ${job.jobId}`);
        cancel.setAttribute('aria-disabled', String(this.pending.has(job.jobId)));
        cancel.onclick = () => {
          if (this.pending.has(job.jobId)) return;
          this.pending.add(job.jobId);
          this.feedback.textContent = '';
          this.render();
          this.post({ type: 'relay:cancel', jobId: job.jobId, cancelId });
        };
        card.append(cancel);
      }
      return card;
    }));
  }
}

function renderJob(job: DurableJobSummary): HTMLLIElement {
  const item = keyed(document.createElement('li'), job.jobId);
  item.className = 'session-card relay-job';
  const heading = document.createElement('strong');
  const provider = PROVIDER_CATALOG[job.provider].name;
  heading.textContent = job.parentProvider ? `${PROVIDER_CATALOG[job.parentProvider].name} → ${provider}` : provider;
  const status = document.createElement('span');
  status.className = 'badge';
  status.textContent = statusNames[job.status];
  item.append(heading, ' ', status);
  if (job.workdirLabel) {
    const workspace = document.createElement('p');
    workspace.textContent = job.workdirLabel;
    item.append(workspace);
  }

  const details = document.createElement('dl');
  appendTime(details, 'Started', job.startedAt);
  if (job.lastHeartbeatAt) appendTime(details, 'Last heartbeat', job.lastHeartbeatAt);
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

function appendTime(list: HTMLDListElement, label: string, timestamp: string) {
  const time = document.createElement('time');
  time.dateTime = timestamp;
  time.textContent = new Date(timestamp).toLocaleString();
  appendDetail(list, label, time);
}

function appendDetail(list: HTMLDListElement, label: string, value: string | HTMLElement) {
  const term = document.createElement('dt');
  term.textContent = label;
  const description = document.createElement('dd');
  description.append(value);
  list.append(term, description);
}
