import { join } from 'node:path';
import { relayJobIdentifier } from '../../shared/events';
import { isRelayTerminalStatus, type RelayTerminalStatus } from '../../shared/relay';
import { object } from '../files';
import { LockBusyError, withFileLock } from '../locks';
import { isProcessId, processStatus } from '../processes';
import { relayRunParts } from '../relay-metadata';
import { readOwnedRun } from './run-record';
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
    operation: (status: RelayTerminalStatus | 'runner_lost') => Promise<T>): Promise<StageStopResult<T>> {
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
      const runner = object(job.runner);
      if (!isProcessId(runner?.pid) || processStatus(runner.pid) !== 'exited') {
        return { outcome: 'blocked', reason: 'runner_exit_unverified' };
      }

      const report = object(job.quiescence);
      // POSIX group disappearance does not prove that descendants never left that group.
      if (!this.windows || report?.scope !== 'job_object' || report.containment !== this.windows.containment ||
          !await this.windows.verifyWorkerExit({ directory, jobId, worker: object(job.worker) })) {
        return { outcome: 'blocked', reason: 'worker_exit_unverified' };
      }
      return { outcome: 'verified', value: await operation(job.status as RelayTerminalStatus | 'runner_lost') };
    }).catch((error): StageStopResult<T> => {
      if (error instanceof LockBusyError) return { outcome: 'blocked', reason: 'runner_lock_held' };
      throw error;
    });
  }
}

function blockedReason(job: Record<string, unknown> | undefined, stageId: string): StageStopBlockReason | undefined {
  if (!job || job.stage_id !== stageId) return 'job_unavailable';
  if (job.status === 'queued' || job.status === 'running') return 'worker_active';
  if ((!isRelayTerminalStatus(job.status) && job.status !== 'runner_lost') ||
      typeof job.finished_at !== 'number' || !Number.isSafeInteger(job.finished_at) || job.finished_at <= 0 ||
      object(job.quiescence)?.state !== 'verified_stopped') return 'worker_exit_unverified';
}
