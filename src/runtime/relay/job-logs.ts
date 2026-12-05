import { join } from 'node:path';
import { relayJobIdentifier } from '../../shared/events';
import { relayLogStreams, type RelayLogStream, type RelayProvider } from '../../shared/relay';
import { errorCode, readBoundedFile, RuntimeError } from '../files';
import { redactCredentials } from '../private-text';
import { relayRunParts } from '../relay-metadata';
import { readOwnedRun } from './run-record';
import { canonicalDirectory, jobDirectory } from './workspace-paths';

export interface RelayLogsTarget {
  workspace: string;
  jobId: string;
  provider: RelayProvider;
  startedAt: string;
}

const tailLimits: Record<RelayLogStream, number> = { stdout: 16_384, stderr: 16_384, runner: 4096 };
const ansiSequence = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'g');

export async function readRelayLogTails({ workspace, jobId, provider, startedAt }: RelayLogsTarget) {
  if (!relayJobIdentifier(jobId)) return;
  const root = await canonicalDirectory(workspace);
  const directory = await jobDirectory(root, [...relayRunParts, jobId], false);
  const record = await readOwnedRun(directory, jobId, provider);
  if (record.created_at !== Date.parse(startedAt)) return;
  const tails = await Promise.all(relayLogStreams.map(stream => readTail(directory, stream)));
  return tails.filter(tail => tail !== undefined);
}

async function readTail(directory: string, stream: RelayLogStream) {
  try {
    const { bytes, offset } = await readBoundedFile(join(directory, `${stream}.log`), {
      maxBytes: tailLimits[stream],
      tail: true,
      validate: info => {
        if (info.nlink !== 1) throw new RuntimeError('Expected an unshared Relay log file.');
      },
    });
    if (!bytes.length) return;
    // Drop the clipped line so a partial token or UTF-8 character cannot start the preview.
    const lineBreak = offset ? bytes.indexOf(10) : -1;
    const clean = offset && lineBreak < 0 ? '' : bytes.subarray(lineBreak + 1).toString('utf8')
      .replace(ansiSequence, '').replace(/[\p{Cc}\p{Cf}]/gu, character => /[\t\r\n]/.test(character) ? character : '');
    // The opening marker of a private key may be outside the retained tail.
    const text = redactCredentials(clean).replace(/^[\s\S]*?-----END [\w ]*PRIVATE KEY-----/i, '[redacted]');
    return { stream, text, clipped: offset > 0 };
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}
