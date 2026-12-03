import { spawn } from 'node:child_process';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { errorCode, object, openRegularFile, readBoundedFile, writeAtomically } from '../files';
import { isProcessId } from '../processes';
import { WindowsJobSupervisor } from './windows-supervisor';

export interface WindowsWorkerRequest {
  jobId: string;
  token: string;
  executable: string;
  args: string[];
  workspace: string;
  directory: string;
  env: NodeJS.ProcessEnv;
  timeoutSeconds: number;
}

export interface WindowsWorkerResult {
  status: 'completed' | 'failed' | 'cancelled' | 'timed_out';
  quiescence: 'verified_stopped' | 'unknown';
  exitCode?: number | undefined;
  contained?: true;
}

interface LaunchEvidence {
  workerPid: number;
  supervisorStarted: string;
  workerStarted: string;
}

const containment = 'windows_job_object_no_breakaway';
const monitorInterval = 100;

/** Owns a native supervisor process until it reports the Windows job empty. */
export class WindowsWorkerSupervisor {
  constructor(private readonly native = new WindowsJobSupervisor()) {}

  async run(request: WindowsWorkerRequest, heartbeat: (started: boolean) => Promise<void>): Promise<WindowsWorkerResult> {
    const executable = await this.native.prepare();
    const ready = join(request.directory, 'supervisor-ready.json');
    const receipt = join(request.directory, 'supervisor-receipt.json');
    const stop = join(request.directory, 'stop');
    const args = [
      '--job-id', request.jobId, '--token', request.token,
      '--ready-file', ready, '--receipt-file', receipt, '--stop-file', stop,
      '--parent-pid', String(process.pid), '--cwd', request.workspace, '--', request.executable, ...request.args,
    ];
    const descriptors: FileHandle[] = [];
    try {
      descriptors.push((await openRegularFile(join(request.directory, 'stdin'))).file);
      descriptors.push(await open(join(request.directory, 'stdout.log'), 'wx', 0o600));
      descriptors.push(await open(join(request.directory, 'stderr.log'), 'wx', 0o600));
      const child = spawn(executable, args, {
        cwd: request.workspace, env: request.env, windowsHide: true, stdio: descriptors.map(file => file.fd),
      });
      let exit: { code: number | null } | undefined;
      const completion = new Promise<void>(resolve => {
        child.once('error', () => { exit = { code: null }; resolve(); });
        child.once('close', code => { exit = { code }; resolve(); });
      });
      let deadline = request.timeoutSeconds ? performance.now() + request.timeoutSeconds * 1000 : Infinity;
      let launch: LaunchEvidence | undefined;
      let expired = false;
      try {
        while (true) {
          // A long-running worker must not accumulate handlers on its exit promise.
          if (!exit) await delay(monitorInterval);
          const pid = child.pid;
          if (!launch && pid !== undefined) launch = await readLaunch(ready, request, pid);
          if (exit) return readResult(receipt, request, pid, launch, exit.code, expired);
          if (performance.now() >= deadline) {
            deadline = Infinity;
            expired = await writeAtomically(stop, '', { createOnly: true }).then(() => true).catch(error => {
              if (errorCode(error) === 'EEXIST') return false;
              throw error;
            });
          }
          await heartbeat(launch !== undefined);
        }
      } catch (error) {
        // Closing the native supervisor's job handle terminates its contained processes.
        child.kill();
        await completion;
        throw error;
      }
    } finally {
      await Promise.allSettled(descriptors.map(file => file.close()));
    }
  }
}

async function readEvidence(path: string, request: WindowsWorkerRequest, pid: number) {
  try {
    const { bytes } = await readBoundedFile(path, { maxBytes: 64 * 1024, whole: true, stable: true });
    const evidence = object(JSON.parse(bytes.toString('utf8')));
    if (evidence?.schema_version === 1 && evidence.job_id === request.jobId && evidence.launch_token === request.token &&
        evidence.supervisor_pid === pid) return evidence;
  } catch {
    // Missing or malformed evidence never establishes containment or quiescence.
  }
}

function isNonBreakaway(evidence: Record<string, unknown>): boolean {
  return evidence.containment === containment && evidence.limit_flags === 0x2000 &&
    evidence.kill_on_job_close === true && evidence.assigned_before_resume === true &&
    evidence.breakaway_allowed === false && evidence.silent_breakaway_allowed === false;
}

async function readLaunch(path: string, request: WindowsWorkerRequest, pid: number): Promise<LaunchEvidence | undefined> {
  const ready = await readEvidence(path, request, pid);
  if (ready && isNonBreakaway(ready) && isProcessId(ready.worker_pid) &&
      typeof ready.supervisor_started === 'string' && typeof ready.worker_started === 'string') {
    return { workerPid: ready.worker_pid,
      supervisorStarted: ready.supervisor_started, workerStarted: ready.worker_started };
  }
}

async function readResult(path: string, request: WindowsWorkerRequest, pid: number | undefined,
  launch: LaunchEvidence | undefined, code: number | null, expired: boolean): Promise<WindowsWorkerResult> {
  const unknown: WindowsWorkerResult = { status: 'failed', quiescence: 'unknown' };
  if (pid === undefined || code === null) return unknown;
  const receipt = await readEvidence(path, request, pid);
  if (receipt?.job_empty_verified !== true || receipt.active_processes !== 0 ||
      receipt.assigned_processes !== 0 || receipt.process_ids_in_list !== 0) return unknown;
  if (receipt.never_launched === true && receipt.containment === 'none_launched' &&
      receipt.terminated_by === 'cancel_before_launch' && !launch) {
    return { status: expired ? 'timed_out' : 'cancelled', quiescence: 'verified_stopped' };
  }
  if (!launch || !isNonBreakaway(receipt) || receipt.worker_pid !== launch.workerPid ||
      receipt.supervisor_started !== launch.supervisorStarted || receipt.worker_started !== launch.workerStarted) return unknown;
  if (receipt.terminated_by === 'cancel') {
    return { status: expired ? 'timed_out' : 'cancelled', quiescence: 'verified_stopped', contained: true };
  }
  return {
    status: receipt.terminated_by === 'worker_exit' && code === 0 && receipt.worker_exit_code === 0 ? 'completed' : 'failed',
    quiescence: 'verified_stopped',
    contained: true,
    exitCode: typeof receipt.worker_exit_code === 'number' ? receipt.worker_exit_code : undefined,
  };
}
