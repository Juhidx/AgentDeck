import { join } from 'node:path';
import type { RelayModelOverrides, RelayProvider } from '../../shared/relay';
import { json, writeAtomically } from '../files';
import type { relayJobOwner } from '../relay-metadata';
import type { NoWorkerEvidence, WorkerActivity, WorkerExitProof, WorkerResult } from './process-supervisor';

type JobStatus = 'queued' | 'running' | WorkerResult['status'];
export type RunnerLogEvent = readonly [at: number, event: string];
export type RunOutputIssue = 'unusable_provider_answer';

export interface RunIdentity {
  id: string;
  agent: RelayProvider;
  owner: typeof relayJobOwner;
  created_at: number;
  timeout_seconds: number;
  max_silence_s: number;
  request_hash: unknown;
  stage_id: string | undefined;
  requested_overrides: RelayModelOverrides | undefined;
}

interface RunnerIdentity {
  pid: number;
  started_at: number | undefined;
}

interface RunMetadata extends RunIdentity {
  status: JobStatus;
  runner: RunnerIdentity & { heartbeat_at: number };
  worker: WorkerActivity | undefined;
  worker_launch: 'pending' | 'starting';
  worker_launch_token_hash?: string;
  finished_at?: number;
  exit_code?: number | undefined;
  result_issue?: RunOutputIssue | undefined;
  quiescence?: {
    state: 'active' | WorkerResult['quiescence'];
    containment: WorkerResult['containment'];
    scope?: WorkerExitProof['scope'] | 'not_launched' | undefined;
    no_worker?: NoWorkerEvidence | undefined;
  };
}

interface RunPublication {
  writeMetadata(metadata: RunMetadata): Promise<void>;
  writeLog(events: readonly RunnerLogEvent[]): Promise<void>;
}

interface RunSetup {
  record: RunIdentity;
  runner: RunnerIdentity;
  exitProof: WorkerExitProof;
  handoffTokenHash: string | undefined;
}

export function writeRunnerLog(directory: string, events: readonly RunnerLogEvent[]): Promise<void> {
  // Keep the log bounded to lifecycle transitions. Never include worker input,
  // output, or exception messages, which can contain secrets and local paths.
  const contents = events.map(([at, event]) => `${new Date(at).toISOString()} ${event}\n`).join('');
  return writeAtomically(join(directory, 'runner.log'), contents).catch(() => undefined);
}

export function runFilePublication(directory: string): RunPublication {
  return {
    writeMetadata: metadata => writeAtomically(join(directory, 'meta.json'), json(metadata)),
    writeLog: events => writeRunnerLog(directory, events),
  };
}

export class RelayRunLifecycle {
  private readonly log: RunnerLogEvent[];
  private status: JobStatus = 'queued';
  private heartbeatAt = 0;
  private activity: WorkerActivity | undefined;
  private handedToSupervisor = false;
  private finished = false;
  private pendingPublication = Promise.resolve();

  constructor(
    private readonly setup: RunSetup,
    private readonly publication: RunPublication,
    private readonly clock = Date.now,
  ) {
    this.log = [[setup.record.created_at, 'queued']];
  }

  async begin(): Promise<void> {
    this.appendLog('runner_started');
    await this.publication.writeLog(this.log);
    await this.publish('queued');
  }

  async prepareHandoff(): Promise<void> {
    // Persist the handoff and token digest before the supervisor can launch.
    await this.publish('queued', true);
    this.handedToSupervisor = true;
  }

  recordActivity(worker?: WorkerActivity): Promise<void> {
    return this.serializePublication(async () => {
      if (this.finished) return;
      this.activity = worker ?? this.activity;
      const next = this.activity ? 'running' : this.status;
      if (next !== this.status) {
        const event = await this.writeTransitionLog('worker_running');
        await this.publish(next);
        this.log.push(event);
      } else if (this.clock() - this.heartbeatAt >= 5000) {
        await this.publish(next);
      }
    });
  }

  failedResult(): WorkerResult {
    return { status: 'failed', quiescence: this.handedToSupervisor ? 'unknown' : 'verified_stopped' };
  }

  recordCleanupFailure(): void {
    this.appendLog('cleanup_failed');
  }

  finish(result: WorkerResult, outputIssue?: RunOutputIssue): Promise<number> {
    return this.serializePublication(async () => {
      if (this.finished) return this.heartbeatAt;
      const event = await this.writeTransitionLog(
        `outcome=${result.status} quiescence=${result.quiescence}${outputIssue ? ` issue=${outputIssue}` : ''}`);
      await this.publish(result.status, this.handedToSupervisor, result, outputIssue);
      this.log.push(event);
      this.finished = true;
      return this.heartbeatAt;
    });
  }

  private serializePublication<T>(write: () => Promise<T>): Promise<T> {
    // An in-flight heartbeat must settle before the terminal metadata is written.
    const publication = this.pendingPublication.then(write);
    this.pendingPublication = publication.then(() => undefined, () => undefined);
    return publication;
  }

  private async writeTransitionLog(message: string): Promise<RunnerLogEvent> {
    const event: RunnerLogEvent = [this.clock(), message];
    await this.publication.writeLog([...this.log, event]);
    return event;
  }

  private appendLog(event: string): void {
    this.log.push([this.clock(), event]);
  }

  private async publish(status: JobStatus, starting = this.handedToSupervisor, result?: WorkerResult,
    outputIssue?: RunOutputIssue): Promise<void> {
    const { record, runner, exitProof, handoffTokenHash } = this.setup;
    const heartbeatAt = this.clock();
    await this.publication.writeMetadata({
      ...record, status, runner: { ...runner, heartbeat_at: heartbeatAt },
      worker: this.activity,
      worker_launch: starting ? 'starting' : 'pending',
      ...(starting && handoffTokenHash && { worker_launch_token_hash: handoffTokenHash }),
      ...(!result && status === 'running' && {
        quiescence: { state: 'active', containment: exitProof.containment },
      }),
      ...(result && {
        finished_at: heartbeatAt, exit_code: result.exitCode, result_issue: outputIssue,
        quiescence: {
          state: result.quiescence, containment: result.containment,
          scope: result.quiescence === 'verified_stopped' ?
            (result.containment ? exitProof.scope : 'not_launched') : undefined,
          no_worker: result.noWorker,
        },
      }),
    });
    this.status = status;
    this.heartbeatAt = heartbeatAt;
  }
}
