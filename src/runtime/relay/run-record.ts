import { join } from 'node:path';
import { isRelayProvider, type RelayProvider } from '../../shared/relay';
import { FileReplacedError, object, readBoundedFile, RuntimeError } from '../files';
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
