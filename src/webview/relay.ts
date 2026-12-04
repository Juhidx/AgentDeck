import { PROVIDER_CATALOG } from '../shared/providers.js';
import type { DurableJobSummary, RelayJobStatus, RelayQuiescence } from '../shared/relay.js';
import type { RelayJobsUpdate } from '../shared/rpc.js';
import { element } from './dom.js';
import { keyed, patch } from './patch.js';

const statusNames: Record<RelayJobStatus, string> = {
  queued: 'Queued', running: 'Running', cancelling: 'Cancelling', completed: 'Completed',
  failed: 'Failed', timed_out: 'Timed out', runner_lost: 'Runner lost', cancelled: 'Cancelled',
};

const stoppedScopes: Record<Extract<RelayQuiescence, { state: 'verified_stopped' }>['scope'], string> = {
  job_object: 'Job Object empty', process_group: 'Process group stopped',
  not_launched: 'Worker did not launch', host_reboot: 'Host rebooted',
};

export function renderRelayJobs(update: RelayJobsUpdate) {
  const status = element('relay-status', HTMLElement);
  const jobs = update.status === 'available' ? update.jobs : [];
  const text = update.status === 'unavailable' ? 'Could not read local Relay jobs.' :
    jobs.length === 0 ? 'No recent Relay jobs.' : '';
  if (status.textContent !== text) status.textContent = text;
  status.hidden = !text;
  patch(element('relay-jobs', HTMLElement), jobs.map(renderJob));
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
