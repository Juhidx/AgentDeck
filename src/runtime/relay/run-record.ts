import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { isRelayProvider, type RelayProvider } from '../../shared/relay';
import { errorCode, object, readBoundedFile, RuntimeError } from '../files';
import { isProcessId, processStartedAt, processStatus } from '../processes';
import { readRelayMetadata, relayJobOwner } from '../relay-metadata';

export async function readOwnedRun(directory: string, id: string, provider?: RelayProvider) {
  const { bytes } = await readRelayMetadata(() =>
    readBoundedFile(join(directory, 'meta.json'), { maxBytes: 64 * 1024, whole: true, stable: true }));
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
  const currentStart = await processStartedAt(pid);
  if (currentStart === undefined) return processStatus(pid) === 'exited';
  // POSIX `ps lstart` has 1-second resolution; require a >2s gap to avoid false positives.
  const margin = process.platform === 'win32' ? 0 : 2000;
  if (typeof savedStart === 'number' && Number.isSafeInteger(savedStart) && savedStart > 0) return currentStart > savedStart + margin;
  // Older runners recorded only a heartbeat. Require a clear gap from their last write.
  return typeof heartbeat === 'number' && Number.isSafeInteger(heartbeat) && heartbeat > 0 && currentStart > heartbeat + 2000;
}
