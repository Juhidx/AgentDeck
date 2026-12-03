import { errorCode } from './files';

export function isProcessId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff;
}

export function processStatus(pid: number): 'running' | 'denied' | 'exited' | 'unknown' {
  if (!isProcessId(pid)) return 'unknown';
  try {
    process.kill(pid, 0);
    return 'running';
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EPERM') return 'denied';
    if (code === 'ESRCH') return 'exited';
    return 'unknown';
  }
}

export function isPidAlive(pid: number): boolean {
  const status = processStatus(pid);
  return status === 'running' || status === 'denied';
}
