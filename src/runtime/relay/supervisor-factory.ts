import { PosixWorkerSupervisor } from './posix-worker';
import type { ProcessSupervisor } from './process-supervisor';
import { WindowsJobSupervisor } from './windows-supervisor';
import { WindowsWorkerSupervisor } from './windows-worker';

export function createProcessSupervisor(home?: string): ProcessSupervisor {
  return process.platform === 'win32' ?
    new WindowsWorkerSupervisor(new WindowsJobSupervisor(home)) : new PosixWorkerSupervisor();
}
