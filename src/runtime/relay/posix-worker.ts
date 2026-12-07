import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { errorCode, RuntimeError } from '../files';
import { isProcessId } from '../processes';
import { type RecordedWorker, type ProcessSupervisor, type WorkerHeartbeat, type WorkerRequest, type WorkerResult,
  withWorkerStdio } from './process-supervisor';

const monitorInterval = 100;
const terminateGraceMs = 1000;
const killGraceMs = 3000;
type GroupObservation = 'observed' | 'absent' | 'unknown';

/** Owns a new POSIX session and verifies the original worker process group is gone. */
export class PosixWorkerSupervisor implements ProcessSupervisor {
  readonly exitProof = { containment: 'posix_process_group', scope: 'process_group' } as const;
  readonly supportsStagedWrites = false;

  verifyWorkerExit({ worker }: RecordedWorker) {
    const pid = worker?.pid;
    if (isProcessId(pid) && pid === worker?.process_group_id && signalGroup(pid, 0) === 'absent') {
      return this.exitProof;
    }
  }

  async run(request: WorkerRequest, heartbeat: WorkerHeartbeat): Promise<WorkerResult> {
    if (process.platform !== 'linux' && process.platform !== 'darwin') {
      throw new RuntimeError('POSIX Relay supervision requires Linux or macOS.');
    }
    const stop = join(request.directory, 'stop');
    if (await stopRequested(stop)) return { status: 'cancelled', quiescence: 'verified_stopped', noWorker: { kind: 'not_spawned' } };

    let childPid: number | undefined;
    return withWorkerStdio<WorkerResult>(request.directory, async stdio => {
      const child = spawn(request.executable, request.args, {
        cwd: request.workspace, env: request.env, detached: true, stdio,
      });
      childPid = child.pid;
      const monitor = new AbortController();
      child.once('exit', () => monitor.abort());
      await once(child, 'spawn');
      const pid = child.pid;
      if (!isProcessId(pid)) throw new RuntimeError('Could not identify the POSIX Relay process group.');

      // On POSIX, detached spawn starts a session with the child's PID as its PGID.
      // Use only this live runner's child identity, never a PID read from job metadata.
      const worker = { pid, process_group_id: pid };
      const deadline = request.timeoutSeconds ? performance.now() + request.timeoutSeconds * 1000 : Infinity;
      let interrupted: 'cancelled' | 'timed_out' | undefined;
      try {
        await heartbeat(worker);
        while (child.exitCode === null && child.signalCode === null) {
          if (await stopRequested(stop)) interrupted = 'cancelled';
          else if (performance.now() >= deadline) interrupted = 'timed_out';
          if (interrupted) break;
          await delay(monitorInterval, undefined, { signal: monitor.signal }).catch(error => {
            if (errorCode(error) !== 'ABORT_ERR') throw error;
          });
          // Start teardown as soon as the leader is reaped to narrow the PGID-reuse window.
          if (monitor.signal.aborted) break;
          await heartbeat(worker);
        }
      } catch (error) {
        await terminateGroup(pid);
        throw error;
      }

      if (!(await terminateGroup(pid))) {
        return { status: 'failed', quiescence: 'unknown', containment: this.exitProof.containment };
      }
      const code = child.exitCode;
      return {
        status: interrupted ?? (code === 0 ? 'completed' : 'failed'),
        quiescence: 'verified_stopped',
        containment: this.exitProof.containment,
        exitCode: code ?? undefined,
      };
    }).catch((error): WorkerResult => {
      if (childPid !== undefined) throw error;
      return { status: 'failed', quiescence: 'verified_stopped', noWorker: { kind: 'not_spawned' } };
    });
  }
}

async function stopRequested(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

function signalGroup(pid: number, signal: 0 | 'SIGTERM' | 'SIGKILL'): GroupObservation {
  try {
    process.kill(-pid, signal);
    return 'observed';
  } catch (error) {
    return errorCode(error) === 'ESRCH' ? 'absent' : 'unknown';
  }
}

async function terminateGroup(pid: number): Promise<boolean> {
  const term = signalGroup(pid, 'SIGTERM');
  if (term === 'absent') return true;
  const afterTerm = await waitForGroupExit(pid, terminateGraceMs);
  if (afterTerm === 'absent') return true;
  const kill = signalGroup(pid, 'SIGKILL');
  return kill === 'absent' || (await waitForGroupExit(pid, killGraceMs)) === 'absent';
}

async function waitForGroupExit(pid: number, grace: number): Promise<GroupObservation> {
  const deadline = performance.now() + grace;
  while (true) {
    const state = signalGroup(pid, 0);
    if (state === 'absent') return state;
    // macOS may report EPERM while the last member is exiting. Only a
    // subsequent ESRCH confirms the group is absent.
    const remaining = deadline - performance.now();
    if (remaining <= 0) return state;
    await delay(Math.min(monitorInterval, remaining));
  }
}
