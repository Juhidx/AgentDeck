import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { relayLaunchTokenEnv, sanitizedChildEnv } from '../child-environment';
import { errorCode, hash, object, readBoundedFile, writeAtomically } from '../files';
import { isProcessId } from '../processes';
import { readRelayMetadata } from '../relay-metadata';
import { WindowsJobSupervisor } from './windows-supervisor';
import { type NoWorkerEvidence, type RecordedWorker, type ProcessSupervisor, type WorkerActivity, type WorkerHeartbeat, type WorkerRequest,
  type WorkerResult, withWorkerStdio } from './process-supervisor';

type WindowsLaunch = NonNullable<WorkerActivity['windows_launch']>;
type LaunchEvidence = { pid: number; windows_launch: WindowsLaunch };

const containment = 'windows_job_object_no_breakaway';
const preLaunchMonitorInterval = 100;
const postLaunchMonitorInterval = 500;
const readyName = 'supervisor-ready.json';
const receiptName = 'supervisor-receipt.json';
const fileTime = /^[1-9][0-9]{0,19}$/;
const preLaunchExitCodes = new Map([
  ['cancel_before_launch', 0],
  ['parent_already_exited', 0],
  ['parent_pid_recycled', 0],
  ['worker_create_failed', 91],
  ['job_setup_failed', 93],
]);

/** Owns a native supervisor process until it reports the Windows job empty. */
export class WindowsWorkerSupervisor implements ProcessSupervisor {
  readonly exitProof = { containment, scope: 'job_object' } as const;
  readonly supportsStagedWrites = true;

  constructor(private readonly native = new WindowsJobSupervisor()) {}

  async verifyWorkerExit({ directory, jobId, worker }: RecordedWorker) {
    const saved = object(worker?.windows_launch);
    if (!isProcessId(worker?.pid) || !isProcessId(saved?.supervisor_pid) ||
        typeof saved.launch_token_hash !== 'string' || !/^[a-f0-9]{64}$/.test(saved.launch_token_hash) ||
        !isFileTime(saved.supervisor_started) || !isFileTime(saved.worker_started)) return;
    const launch: LaunchEvidence = {
      pid: worker.pid,
      windows_launch: {
        supervisor_pid: saved.supervisor_pid, supervisor_started: saved.supervisor_started,
        worker_started: saved.worker_started, launch_token_hash: saved.launch_token_hash,
      },
    };
    // The original runner recorded these identities from the native ready file while it owned the child.
    const receipt = await readEvidence(join(directory, receiptName), jobId, saved.launch_token_hash, saved.supervisor_pid);
    if (isEmptyJob(receipt) && matchesLaunch(receipt, launch) &&
        (receipt.terminated_by === 'parent_exit' || receipt.terminated_by === 'worker_exit' || receipt.terminated_by === 'cancel')) {
      return this.exitProof;
    }
  }

  async verifyNeverLaunched(directory: string, jobId: string, value: Record<string, unknown>): Promise<boolean> {
    const { supervisorPid, supervisorStarted, tokenHash } = value;
    if (value.kind !== 'windows_receipt' || !isProcessId(supervisorPid) || !isFileTime(supervisorStarted) ||
        typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(tokenHash)) return false;
    const receipt = await readNeverLaunched(directory, jobId, tokenHash, supervisorPid);
    return receipt?.supervisor_started === supervisorStarted;
  }

  async recoverNeverLaunched(directory: string, jobId: string, tokenHash: unknown) {
    if (typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(tokenHash)) return;
    const receipt = await readNeverLaunched(directory, jobId, tokenHash);
    if (receipt) return noWorkerProof(receipt, tokenHash);
  }

  async run(request: WorkerRequest, heartbeat: WorkerHeartbeat): Promise<WorkerResult> {
    const executable = await this.native.prepare().catch(() => undefined);
    if (!executable) return { status: 'failed', quiescence: 'verified_stopped', noWorker: { kind: 'not_spawned' } };
    const ready = join(request.directory, readyName);
    const receipt = join(request.directory, receiptName);
    const tokenHash = hash(request.token);
    const stop = join(request.directory, 'stop');
    const args = [
      '--job-id', request.jobId,
      '--ready-file', ready, '--receipt-file', receipt, '--stop-file', stop,
      '--parent-pid', String(process.pid), '--cwd', request.workspace, '--', request.executable, ...request.args,
    ];
    let spawnAttempted = false;
    return withWorkerStdio<WorkerResult>(request.directory, async stdio => {
      // libuv's default child job closes with the runner. The native supervisor must survive
      // that exit so it can observe the parent handle, empty its own Job Object, and write proof.
      spawnAttempted = true;
      const child = spawn(executable, args, {
        cwd: request.workspace, env: { ...sanitizedChildEnv(request.env), [relayLaunchTokenEnv]: request.token },
        detached: true, windowsHide: true, stdio,
      });
      let exit: { code: number | null } | undefined;
      let spawnFailed = false;
      const exitController = new AbortController();
      const completion = new Promise<void>(resolve => {
        child.once('error', () => {
          spawnFailed = child.pid === undefined;
          exit = { code: null };
          exitController.abort();
          resolve();
        });
        child.once('close', code => { exit = { code }; exitController.abort(); resolve(); });
      });
      let deadline = request.timeoutSeconds ? performance.now() + request.timeoutSeconds * 1000 : Infinity;
      let launch: LaunchEvidence | undefined;
      let expired = false;
      try {
        while (true) {
          // A long-running worker must not accumulate handlers on its exit promise.
          if (!exit) {
            const interval = launch ? postLaunchMonitorInterval : preLaunchMonitorInterval;
            const waitMs = Number.isFinite(deadline)
              ? Math.max(0, Math.min(interval, deadline - performance.now()))
              : interval;
            if (waitMs > 0) await delay(waitMs, undefined, { signal: exitController.signal }).catch(() => undefined);
          }
          const pid = child.pid;
          if (!launch && pid !== undefined) launch = await readLaunch(ready, request.jobId, tokenHash, pid);
          if (exit) {
            if (spawnFailed) return { status: 'failed', quiescence: 'verified_stopped', noWorker: { kind: 'not_spawned' } };
            if (launch) await heartbeat(launch);
            return readResult(receipt, request.jobId, tokenHash, pid, launch, exit.code, expired);
          }
          if (performance.now() >= deadline) {
            deadline = Infinity;
            expired = await writeAtomically(stop, '', { createOnly: true }).then(() => true).catch(error => {
              if (errorCode(error) === 'EEXIST') return false;
              throw error;
            });
          }
          await heartbeat(launch);
        }
      } catch (error) {
        // Closing the native supervisor's job handle terminates its contained processes.
        child.kill();
        await completion;
        throw error;
      }
    }).catch((error): WorkerResult => {
      if (spawnAttempted) throw error;
      return { status: 'failed', quiescence: 'verified_stopped', noWorker: { kind: 'not_spawned' } };
    });
  }
}

async function readEvidence(path: string, jobId: string, tokenHash: string, pid?: number, kind: 'receipt' | 'ready' = 'receipt') {
  try {
    const { bytes } = await readRelayMetadata(() => readBoundedFile(path, { maxBytes: 64 * 1024, whole: true, stable: true }));
    const evidence = object(JSON.parse(bytes.toString('utf8')));
    if (evidence?.schema_version !== 1 || evidence.job_id !== jobId || !isProcessId(evidence.supervisor_pid) ||
        (pid !== undefined && evidence.supervisor_pid !== pid)) return;
    const evidenceHash = kind === 'ready' ? evidence.launch_token_hash :
      typeof evidence.launch_token === 'string' && hash(evidence.launch_token);
    if (evidenceHash === tokenHash) return evidence;
  } catch {
    // Missing or malformed evidence never establishes containment or quiescence.
  }
}

function isNonBreakaway(evidence: Record<string, unknown>): boolean {
  return evidence.containment === containment && evidence.limit_flags === 0x2000 &&
    evidence.kill_on_job_close === true && evidence.assigned_before_resume === true &&
    evidence.breakaway_allowed === false && evidence.silent_breakaway_allowed === false;
}

function isFileTime(value: unknown): value is string {
  return typeof value === 'string' && fileTime.test(value);
}

async function readLaunch(path: string, jobId: string, tokenHash: string, pid: number): Promise<LaunchEvidence | undefined> {
  const ready = await readEvidence(path, jobId, tokenHash, pid, 'ready');
  if (ready && isNonBreakaway(ready) && isProcessId(ready.worker_pid) &&
      isFileTime(ready.supervisor_started) && isFileTime(ready.worker_started)) {
    return {
      pid: ready.worker_pid,
      windows_launch: {
        supervisor_pid: pid, supervisor_started: ready.supervisor_started,
        worker_started: ready.worker_started, launch_token_hash: tokenHash,
      },
    };
  }
}

function isEmptyJob(receipt: Record<string, unknown> | undefined): receipt is Record<string, unknown> {
  return receipt?.job_empty_verified === true && receipt.active_processes === 0 &&
    receipt.assigned_processes === 0 && receipt.process_ids_in_list === 0;
}

function neverLaunched(receipt: Record<string, unknown> | undefined):
  receipt is Record<string, unknown> & { supervisor_pid: number; supervisor_started: string; terminated_by: string } {
  return isEmptyJob(receipt) && receipt.never_launched === true && receipt.containment === 'none_launched' &&
    typeof receipt.terminated_by === 'string' && preLaunchExitCodes.has(receipt.terminated_by) &&
    receipt.worker_pid === null && receipt.worker_started === null && isProcessId(receipt.supervisor_pid) &&
    isFileTime(receipt.supervisor_started);
}

function noWorkerProof(receipt: { supervisor_pid: number; supervisor_started: string }, tokenHash: string): NoWorkerEvidence {
  return { kind: 'windows_receipt', supervisorPid: receipt.supervisor_pid, supervisorStarted: receipt.supervisor_started, tokenHash };
}

async function readNeverLaunched(directory: string, jobId: string, tokenHash: string, pid?: number) {
  const receipt = await readEvidence(join(directory, receiptName), jobId, tokenHash, pid);
  if (!neverLaunched(receipt)) return;
  const noReady = await lstat(join(directory, readyName)).then(() => false, error => errorCode(error) === 'ENOENT');
  if (noReady) return receipt;
}

function matchesLaunch(receipt: Record<string, unknown>, launch: LaunchEvidence): boolean {
  return receipt.never_launched === false && isNonBreakaway(receipt) && receipt.worker_pid === launch.pid &&
    receipt.supervisor_started === launch.windows_launch.supervisor_started &&
    receipt.worker_started === launch.windows_launch.worker_started;
}

async function readResult(path: string, jobId: string, tokenHash: string, pid: number | undefined,
  launch: LaunchEvidence | undefined, code: number | null, expired: boolean): Promise<WorkerResult> {
  const unknown: WorkerResult = { status: 'failed', quiescence: 'unknown' };
  if (pid === undefined || code === null) return unknown;
  const receipt = await readEvidence(path, jobId, tokenHash, pid);
  if (!isEmptyJob(receipt)) return unknown;
  if (!launch && neverLaunched(receipt) && code === preLaunchExitCodes.get(receipt.terminated_by)) {
    const noWorker = noWorkerProof(receipt, tokenHash);
    const status = receipt.terminated_by === 'cancel_before_launch' ? (expired ? 'timed_out' : 'cancelled') : 'failed';
    return { status, quiescence: 'verified_stopped', noWorker,
      ...(status === 'failed' && { exitCode: code }) };
  }
  if (!launch || !matchesLaunch(receipt, launch)) return unknown;
  if (receipt.terminated_by === 'cancel') {
    return { status: expired ? 'timed_out' : 'cancelled', quiescence: 'verified_stopped', containment };
  }
  return {
    status: receipt.terminated_by === 'worker_exit' && code === 0 && receipt.worker_exit_code === 0 ? 'completed' : 'failed',
    quiescence: 'verified_stopped',
    containment,
    exitCode: typeof receipt.worker_exit_code === 'number' ? receipt.worker_exit_code : undefined,
  };
}
