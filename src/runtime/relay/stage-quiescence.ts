import { join } from 'node:path';
import { relayJobIdentifier } from '../../shared/events';
import { isRelayTerminalStatus, type RelayTerminalStatus } from '../../shared/relay';
import { object } from '../files';
import { LockBusyError, withFileLock } from '../locks';
import { isProcessId, processStatus } from '../processes';
import { relayRunParts } from '../relay-metadata';
import { launchSpecConsumed, readOwnedRun } from './run-record';
import { WindowsWorkerSupervisor } from './windows-worker';
import { jobDirectory } from './workspace-paths';

type StageStopBlockReason = 'job_unavailable' | 'worker_active' | 'runner_exit_unverified' |
  'runner_lock_held' | 'worker_exit_unverified';

type StageStopResult<T> =
  { outcome: 'verified'; value: T } |
  { outcome: 'blocked'; reason: StageStopBlockReason };

/** Revalidates stop evidence before reviewing or removing a linked stage. */
export class StageStopVerifier {
  constructor(private readonly windows = process.platform === 'win32' ? new WindowsWorkerSupervisor() : undefined) {}

  async whileStopped<T>(root: string, stageId: string, jobId: string,
    operation: (status: RelayTerminalStatus | 'runner_lost') => Promise<T>,
    purpose: 'stage_access' | 'abandon' = 'stage_access'): Promise<StageStopResult<T>> {
    if (!relayJobIdentifier(jobId)) return { outcome: 'blocked', reason: 'job_unavailable' };
    const directory = await jobDirectory(root, [...relayRunParts, jobId], false).catch(() => undefined);
    if (!directory) return { outcome: 'blocked', reason: 'job_unavailable' };
    const read = () => readOwnedRun(directory, jobId).catch(() => undefined);

    // Let a queued runner acquire its own lock. We only need the lock after a terminal publication.
    const candidate = blockedReason(await read(), stageId);
    if (candidate) return { outcome: 'blocked', reason: candidate };

    return withFileLock<StageStopResult<T>>(join(directory, 'runner.lock'), async () => {
      const job = await read();
      const blocked = blockedReason(job, stageId);
      if (blocked || !job) return { outcome: 'blocked', reason: blocked ?? 'job_unavailable' };
      const report = object(job.quiescence);
      if (report?.scope === 'not_launched') {
        if (purpose === 'abandon' && await this.neverLaunched(directory, jobId, job, report)) {
          return { outcome: 'verified', value: await operation(job.status as RelayTerminalStatus | 'runner_lost') };
        }
        return { outcome: 'blocked', reason: 'worker_exit_unverified' };
      }
      const runner = object(job.runner);
      if (!isProcessId(runner?.pid) || processStatus(runner.pid) !== 'exited') {
        return { outcome: 'blocked', reason: 'runner_exit_unverified' };
      }

      // POSIX group disappearance does not prove that descendants never left that group.
      if (!this.windows || report?.scope !== 'job_object' || report.containment !== this.windows.containment ||
          !await this.windows.verifyWorkerExit({ directory, jobId, worker: object(job.worker) })) {
        return { outcome: 'blocked', reason: 'worker_exit_unverified' };
      }
      return { outcome: 'verified', value: await operation(job.status as RelayTerminalStatus | 'runner_lost') };
    }, { waitMs: 300, verifyOwnerIdentity: true }).catch((error): StageStopResult<T> => {
      if (error instanceof LockBusyError) return { outcome: 'blocked', reason: 'runner_lock_held' };
      throw error;
    });
  }

  private async neverLaunched(directory: string, jobId: string, job: Record<string, unknown>, report: Record<string, unknown>) {
    if (job.status === 'completed' || job.worker !== undefined || !await launchSpecConsumed(directory)) return false;
    if (job.worker_launch === 'pending') return true;
    if (job.worker_launch !== 'starting') return false;
    const evidence = object(report.no_worker);
    if (evidence?.kind === 'not_spawned') return true;
    if (evidence?.kind === 'windows_receipt' && this.windows) {
      return this.windows.verifyNeverLaunched(directory, jobId, evidence);
    }
    return false;
  }
}

function blockedReason(job: Record<string, unknown> | undefined, stageId: string): StageStopBlockReason | undefined {
  if (!job || job.stage_id !== stageId) return 'job_unavailable';
  if (job.status === 'queued' || job.status === 'running') return 'worker_active';
  if ((!isRelayTerminalStatus(job.status) && job.status !== 'runner_lost') ||
      typeof job.finished_at !== 'number' || !Number.isSafeInteger(job.finished_at) || job.finished_at <= 0 ||
      object(job.quiescence)?.state !== 'verified_stopped') return 'worker_exit_unverified';
}
