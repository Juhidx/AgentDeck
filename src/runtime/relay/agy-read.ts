import { TextDecoder } from 'node:util';
import { relayJobIdentifier } from '../../shared/events';
import { object, RuntimeError } from '../files';
import { relayRunParts } from '../relay-metadata';
import type { RelayMcpTool } from './mcp-tool';
import { readOwnedRun } from './run-record';
import { readScopedFile } from './stage-files';
import { normalizeStageScope } from './staged-workspaces';
import { canonicalDirectory, jobDirectory } from './workspace-paths';

const maxReadBytes = 32 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });
export const agyReadToolName = 'read_workspace';

export class AgyWorkspaceReader implements RelayMcpTool {
  readonly definition = {
    name: agyReadToolName,
    description: 'Read one UTF-8 file by its exact path relative to the assigned workspace.',
    inputSchema: {
      type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };

  constructor(private readonly workspace: string) {}

  async run(input: unknown): Promise<{ text: string }> {
    const path = object(input)?.path;
    if (typeof path !== 'string') throw new RuntimeError('Provide an exact workspace-relative file path.');
    try {
      const root = await canonicalDirectory(this.workspace);
      if (root !== this.workspace) throw new Error('Workspace moved.');
      const [target] = normalizeStageScope([path]);
      const file = await readScopedFile(root, target!, { maxBytes: maxReadBytes, requireSingleLink: true });
      if (!file || file.bytes.includes(0)) throw new Error('File is missing or binary.');
      return { text: utf8.decode(file.bytes) };
    } catch {
      throw new RuntimeError('Could not read the requested workspace file. Use an unlinked UTF-8 file of up to 32 KiB.');
    }
  }
}

export async function activeAgyWorkspace(workingDirectory: string, jobIdValue: unknown): Promise<string> {
  const jobId = relayJobIdentifier(jobIdValue);
  if (!jobId) throw new RuntimeError('Antigravity Relay requires an active owned run.');
  const workspace = await canonicalDirectory(workingDirectory);
  const directory = await jobDirectory(workspace, [...relayRunParts, jobId], false);
  const record = await readOwnedRun(directory, jobId, 'antigravity');
  if (record.worker_launch !== 'starting' || (record.status !== 'running' && record.status !== 'queued')) {
    throw new RuntimeError('Antigravity Relay requires an active owned run.');
  }
  return workspace;
}
