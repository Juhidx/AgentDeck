import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RelayModelOverrides } from '../../../shared/relay';
import { findExecutable, pathDirectories } from '../../executables';
import { object, RuntimeError } from '../../files';
import { RelayProviderAdapter } from './adapter';
import { resolveRelayBinary } from './executable';

/** Keeps Claude's consult route restricted to local file-reading tools. */
export class ClaudeRelayAdapter extends RelayProviderAdapter {
  readonly provider = 'claude';
  readonly reasoningEfforts = ['low', 'medium', 'high', 'max'] as const;

  constructor(private readonly resolveBinary = () => resolveRelayBinary('CLAUDE_BIN', findClaudeBinary)) { super(); }

  protected async prepareRead({ model, reasoningEffort }: RelayModelOverrides) {
    const executable = await this.resolveBinary();
    if (!executable) throw new RuntimeError('Install the Claude Code CLI and make it available on PATH to start Relay jobs.');
    const readTools = 'Read,Glob,Grep';
    const args = ['-p', '--output-format', 'json', '--safe-mode', '--no-session-persistence',
      '--tools', readTools, '--allowedTools', readTools, '--disallowedTools', 'mcp__*',
      '--permission-mode', 'dontAsk', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--append-system-prompt', 'Use only your own tools for the assigned task. Do not delegate.'];
    if (model) args.push('--model', model);
    if (reasoningEffort) args.push('--effort', reasoningEffort);
    return { executable, args };
  }

  override completedAnswer(stdout: string): string | undefined {
    try {
      const envelope = object(JSON.parse(stdout));
      if (envelope && !claudeReportedError(envelope.is_error) &&
          typeof envelope.result === 'string' && envelope.result.trim()) return envelope.result;
    } catch {
      // Print mode must return an answer envelope before a run can complete.
    }
  }
}

function claudeReportedError(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  const record = object(value);
  return record ? Object.keys(record).length > 0 : Boolean(value);
}

async function findClaudeBinary(): Promise<string | undefined> {
  const windows = process.platform === 'win32';
  const name = windows ? 'claude.exe' : 'claude';
  const directories = pathDirectories();
  const native = await findExecutable(directories, [name]);
  if (native) return native;
  if (windows) {
    // Resolve the native npm entry without running its .cmd shim.
    const packages = directories.map(directory => join(directory, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'));
    const npm = await findExecutable(packages, [name]);
    if (npm) return npm;
  }
  return findExecutable([join(homedir(), '.local', 'bin')], [name]);
}
