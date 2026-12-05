import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { isRelayProvider, type RelayProvider } from '../../shared/relay';
import { errorCode, FileReplacedError, object, readBoundedFile, RuntimeError } from '../files';
import { isProcessId, processStatus, windowsProcessStartedAt } from '../processes';
import { relayJobOwner } from '../relay-metadata';

export async function readOwnedRun(directory: string, id: string, provider?: RelayProvider) {
  const read = () => readBoundedFile(join(directory, 'meta.json'), { maxBytes: 64 * 1024, whole: true, stable: true });
  const { bytes } = await read().catch(error => {
    // The detached runner can atomically replace metadata during a status or retry read.
    if (error instanceof FileReplacedError) return read();
    throw error;
  });
  const record = object(JSON.parse(bytes.toString('utf8')));
  if (record?.owner !== relayJobOwner || record.id !== id || !isRelayProvider(record.agent) ||
      (provider !== undefined && record.agent !== provider)) {
    throw new RuntimeError('No AgentDeck Relay job matches this ID, workspace, and provider.');
  }
  return record;
}

// Check under the runner lock. A spec that still exists could be consumed by
// a queued runner after the lock is released.
export async function launchSpecConsumed(directory: string): Promise<boolean> {
  try {
    await lstat(join(directory, 'launch.json'));
    return false;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return true;
    throw error;
  }
}

export async function recordedRunnerExited(value: unknown): Promise<boolean> {
  const { pid, started_at: savedStart, heartbeat_at: heartbeat } = object(value) ?? {};
  if (!isProcessId(pid)) return false;
  if (processStatus(pid) === 'exited') return true;
  if (process.platform !== 'win32') return false;
  const currentStart = await windowsProcessStartedAt(pid);
  if (currentStart === undefined) return processStatus(pid) === 'exited';
  if (typeof savedStart === 'number' && Number.isSafeInteger(savedStart) && savedStart > 0) return currentStart > savedStart;
  // Older runners recorded only a heartbeat. Require a clear gap from their last write.
  return typeof heartbeat === 'number' && Number.isSafeInteger(heartbeat) && heartbeat > 0 && currentStart > heartbeat + 2000;
}
