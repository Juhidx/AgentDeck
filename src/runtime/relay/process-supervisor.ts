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
  processGroupId?: number;
}

export interface WorkerResult {
  status: RelayTerminalStatus;
  quiescence: 'verified_stopped' | 'unknown';
  exitCode?: number | undefined;
  containment?: WorkerContainment;
}

export type WorkerHeartbeat = (worker?: WorkerActivity) => Promise<void>;

export interface ProcessSupervisor {
  readonly containment: WorkerContainment;
  run(request: WorkerRequest, heartbeat: WorkerHeartbeat): Promise<WorkerResult>;
  verifyOrphanedWorker?(worker: WorkerActivity): { containment: WorkerContainment; scope: 'process_group' } | undefined;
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
