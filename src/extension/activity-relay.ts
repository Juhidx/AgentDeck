import { randomBytes } from 'node:crypto';
import type { DurableRelayJobs } from '../runtime/relay/durable-jobs';
import type { RelayHealthCache } from '../runtime/relay/health';
import type { FleetJobReader } from '../runtime/sources/fleet';
import type { QuotaRefreshResult } from '../shared/quotas';
import { isRelayProvider, type RelayProvider } from '../shared/relay';
import type {
  LiveRow, RelayCancelResult, RelayHealthUpdate, RelayJobsUpdate, RelayRecoverResult, RelayRunningCountUpdate,
} from '../shared/rpc';
import type { LiveSession } from '../shared/sessions';
import { relayHealthUpdate } from './relay-quota';

interface RelayActionTarget {
  actionId: string;
  logsId: string;
  recoverId?: string;
  workspace: string;
  provider: RelayProvider;
  startedAt: string;
  stageId?: string;
}

export interface RelayActivityHost {
  isDisposed(): boolean;
  isWatching(): boolean;
  isShowingRelay(): boolean;
  isShowingLive(): boolean;
  now(): number;
  send(message: RelayJobsUpdate | RelayHealthUpdate | RelayRunningCountUpdate): void;
  poll(): Promise<void>;
}

/**
 * Coordinates Relay durable job status, adapter health polling, running-count badges,
 * and verified cancel/recover/review/logs actions for `ActivityPanel`.
 */
export class RelayActivityCoordinator {
  private relayStamp: string | undefined;
  private relayRunningCount: number | undefined;
  private relayHealthStamp: string | undefined;
  private checkingRelayHealth = false;
  private relayQuotas: QuotaRefreshResult | undefined;
  private relayTargets = new Map<string, RelayActionTarget>();
  private readonly pendingCancels = new Set<string>();
  private readonly pendingRecoveries = new Set<string>();

  constructor(
    private readonly host: RelayActivityHost,
    private readonly fleet: FleetJobReader,
    private readonly relay: DurableRelayJobs,
    private readonly relayHealth: RelayHealthCache,
  ) {}

  get canShowActions(): boolean {
    return this.host.isWatching() && (this.host.isShowingRelay() || this.host.isShowingLive());
  }

  onVisibilityChange(visible: boolean): void {
    this.relayTargets.clear();
    if (visible) {
      this.relayStamp = undefined;
      this.relayRunningCount = undefined;
      this.relayHealthStamp = undefined;
    }
  }

  invalidateView(): void {
    this.relayStamp = undefined;
    this.relayHealthStamp = undefined;
    this.relayTargets.clear();
  }

  dispose(): void {
    this.relayQuotas = undefined;
    this.relayTargets.clear();
  }

  updateQuotas(quotas: QuotaRefreshResult): void {
    if (this.host.isDisposed()) return;
    this.relayQuotas = quotas;
    this.refreshHealth();
  }

  refreshHealth(): void {
    if (!this.host.isWatching() || !this.host.isShowingRelay() || this.checkingRelayHealth) return;
    this.checkingRelayHealth = true;
    void this.relayHealth.read().then(adapters => {
      if (!this.host.isWatching() || !this.host.isShowingRelay()) return;
      const update = relayHealthUpdate(adapters, this.relayQuotas, this.host.now());
      const stamp = JSON.stringify(update);
      if (stamp === this.relayHealthStamp) return;
      this.relayHealthStamp = stamp;
      this.host.send(update);
    }).catch(() => undefined).finally(() => { this.checkingRelayHealth = false; });
  }

  publishRunningCount(rows: readonly LiveSession[]): void {
    // Count Fleet's durable rows before Live can merge a worker into its native session.
    const runningJobs = new Set<string>();
    for (const row of rows) {
      if (row.source === 'fleet' && row.origin === 'relay' && row.relayJobId &&
          row.status === 'active' && isRelayProvider(row.provider)) runningJobs.add(row.relayJobId);
    }
    if (runningJobs.size === this.relayRunningCount) return;
    this.relayRunningCount = runningJobs.size;
    this.host.send({ type: 'relay:runningCount', count: runningJobs.size });
  }

  async update(liveRows: ReadonlyMap<string, LiveRow>): Promise<void> {
    const fullDetails = this.host.isShowingRelay();
    const liveJobIds = new Set([...liveRows.values()].map(row => row.relayJobId).filter(Boolean));
    const entries = fullDetails || liveJobIds.size
      ? await this.fleet.readRelayEntries({ includeLogSizes: fullDetails }).catch(() => undefined) : [];
    if (!this.canShowActions || fullDetails !== this.host.isShowingRelay()) return;
    const targets = new Map<string, RelayActionTarget>();
    const displayedEntries = entries?.filter(({ summary }) => fullDetails || liveJobIds.has(summary.jobId));
    const jobs = displayedEntries?.map(({ summary, ownedWorkspace: workspace, cancelWorkspace, recoverWorkspace,
      reviewWorkspace, abandonWorkspace, logSizes }) => {
      if (!workspace) return summary;
      const { jobId, provider, startedAt } = summary;
      const stageId = reviewWorkspace || abandonWorkspace ? summary.stageId : undefined;
      const previous = this.relayTargets.get(jobId);
      const sameJob = previous?.workspace === workspace && previous.startedAt === startedAt && previous.provider === provider;
      const logsId = sameJob ? previous.logsId : randomBytes(8).toString('hex');
      const actionId = sameJob && previous.stageId === stageId ? previous.actionId : randomBytes(8).toString('hex');
      const previousRecoverId = sameJob ? previous.recoverId : undefined;
      const recoverId = fullDetails && recoverWorkspace ? previousRecoverId ?? randomBytes(8).toString('hex') : undefined;
      targets.set(jobId, { actionId, logsId, workspace, provider, startedAt, ...(stageId && { stageId }),
        ...(recoverId && { recoverId }) });
      return { ...summary, logsId, ...(logSizes && { logSizes }),
        ...(fullDetails && stageId && { reviewId: actionId }), ...(cancelWorkspace && { cancelId: actionId }), ...(recoverId && { recoverId }) };
    });
    this.relayTargets = targets;
    const update: RelayJobsUpdate = jobs
      ? { type: 'relay:update', status: 'available', jobs }
      : { type: 'relay:update', status: 'unavailable' };
    const stamp = JSON.stringify(update);
    if (stamp === this.relayStamp) return;
    this.relayStamp = stamp;
    this.host.send(update);
  }

  async cancelJob(jobId: string, cancelId: string, reply: (message: RelayCancelResult) => void): Promise<void> {
    if (this.pendingCancels.has(jobId)) return;
    const target = this.relayTargets.get(jobId);
    if (!this.canShowActions || !target || target.stageId || target.actionId !== cancelId) {
      reply({ type: 'relay:cancelResult', jobId, outcome: 'unavailable' });
      return;
    }

    this.pendingCancels.add(jobId);
    let outcome: RelayCancelResult['outcome'] = 'unavailable';
    try {
      const { workspace, provider, startedAt } = target;
      const [current] = await this.fleet.readRelayEntries({ jobId, workspace, provider });
      if (current?.cancelWorkspace === workspace && current.summary.startedAt === startedAt &&
          this.relayTargets.get(jobId)?.actionId === cancelId) {
        const result = await this.relay.requestCancellation(workspace, jobId, provider);
        if (result.cancellationRequested) outcome = 'requested';
      }
    } catch {
      outcome = 'failed';
    } finally {
      this.pendingCancels.delete(jobId);
    }
    await this.refreshJobs().catch(() => undefined);
    reply({ type: 'relay:cancelResult', jobId, outcome });
  }

  async reviewTarget(jobId: string, reviewId: string, action: 'review' | 'apply' | 'abandon') {
    const target = this.relayTargets.get(jobId);
    if (!this.host.isWatching() || !this.host.isShowingRelay() || !target?.stageId || target.actionId !== reviewId) return;
    const { workspace, provider, startedAt, stageId } = target;
    const [current] = await this.fleet.readRelayEntries({ jobId, workspace, provider });
    if (!current) return;
    const actionWorkspace = action === 'abandon' ? current.abandonWorkspace ?? current.reviewWorkspace : current.reviewWorkspace;
    if (actionWorkspace === workspace && current.summary.stageId === stageId &&
        (action !== 'apply' || current.summary.status !== 'runner_lost') &&
        current.summary.startedAt === startedAt && this.relayTargets.get(jobId)?.actionId === reviewId) {
      return { workspace, stageId, jobId };
    }
  }

  async recoverJob(jobId: string, recoverId: string, reply: (message: RelayRecoverResult) => void): Promise<void> {
    if (this.pendingRecoveries.has(jobId)) return;
    const target = this.relayTargets.get(jobId);
    if (!this.host.isWatching() || !this.host.isShowingRelay() || target?.recoverId !== recoverId) {
      reply({ type: 'relay:recoverResult', jobId, outcome: 'unavailable' });
      return;
    }

    this.pendingRecoveries.add(jobId);
    let outcome: RelayRecoverResult['outcome'] = 'unavailable';
    try {
      const { workspace, provider, startedAt } = target;
      const [current] = await this.fleet.readRelayEntries({ jobId, workspace, provider });
      if (current?.recoverWorkspace === workspace && current.summary.startedAt === startedAt &&
          this.relayTargets.get(jobId)?.recoverId === recoverId) {
        const result = await this.relay.recover(workspace, jobId, provider);
        if (result.outcome !== 'unchanged') outcome = result.outcome;
      }
    } catch {
      outcome = 'failed';
    } finally {
      this.pendingRecoveries.delete(jobId);
    }
    await this.refreshJobs().catch(() => undefined);
    reply({ type: 'relay:recoverResult', jobId, outcome });
  }

  async logsTarget(jobId: string, logsId: string) {
    const target = this.relayTargets.get(jobId);
    if (!this.canShowActions || target?.logsId !== logsId) return;
    const { workspace, provider, startedAt } = target;
    const [current] = await this.fleet.readRelayEntries({ jobId, workspace, provider });
    if (current?.ownedWorkspace === workspace && current.summary.startedAt === startedAt &&
        this.relayTargets.get(jobId)?.logsId === logsId) return { workspace, jobId, provider, startedAt };
  }

  async refreshJobs(): Promise<void> {
    if (this.canShowActions) await this.host.poll();
  }
}
