import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { RelayTerminalStatus } from '../../shared/relay';
import { openRegularFile } from '../files';

export type WorkerContainment = 'windows_job_object_no_breakaway' | 'posix_process_group';

export interface WorkerRequest {
  jobId: string;
  token: string;
  executable: string;
  args: string[];
  workspace: string;
  directory: string;
  env: NodeJS.ProcessEnv;
  timeoutSeconds: number;
}

export interface WorkerActivity {
  pid: number;
  process_group_id?: number;
  windows_launch?: {
    supervisor_pid: number;
    supervisor_started: string;
    worker_started: string;
    launch_token_hash: string;
  };
}

export type WorkerExitProof =
  { containment: 'posix_process_group'; scope: 'process_group' } |
  { containment: 'windows_job_object_no_breakaway'; scope: 'job_object' };

export interface RecordedWorker {
  directory: string;
  jobId: string;
  worker: Record<string, unknown> | undefined;
}

export type NoWorkerEvidence = { kind: 'not_spawned' } | {
  kind: 'windows_receipt';
  supervisorPid: number;
  supervisorStarted: string;
  tokenHash: string;
};

export interface WorkerResult {
  status: RelayTerminalStatus;
  quiescence: 'verified_stopped' | 'unknown';
  exitCode?: number | undefined;
  containment?: WorkerContainment;
  noWorker?: NoWorkerEvidence;
}

export type WorkerHeartbeat = (worker?: WorkerActivity) => Promise<void>;

export interface ProcessSupervisor {
  readonly exitProof: WorkerExitProof;
  readonly supportsStagedWrites: boolean;
  run(request: WorkerRequest, heartbeat: WorkerHeartbeat): Promise<WorkerResult>;
  verifyWorkerExit(run: RecordedWorker): WorkerExitProof | undefined | Promise<WorkerExitProof | undefined>;
  verifyNeverLaunched?(directory: string, jobId: string, evidence: Record<string, unknown>): Promise<boolean>;
  recoverNeverLaunched?(directory: string, jobId: string, tokenHash: unknown): Promise<NoWorkerEvidence | undefined>;
}

export async function withWorkerStdio<T>(directory: string, run: (descriptors: number[]) => Promise<T>): Promise<T> {
  const files: FileHandle[] = [];
  try {
    files.push((await openRegularFile(join(directory, 'stdin'))).file);
    files.push(await open(join(directory, 'stdout.log'), 'wx', 0o600));
    files.push(await open(join(directory, 'stderr.log'), 'wx', 0o600));
    return await run(files.map(file => file.fd));
  } finally {
    await Promise.allSettled(files.map(file => file.close()));
  }
}
