import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { RelayProvider } from '../../shared/relay';
import { executablePath, findExecutable, pathDirectories } from '../executables';
import { object, RuntimeError } from '../files';
import { findCodexBinary } from '../sources/codex-login';

export interface RelayModelOverrides {
  model?: string;
  reasoningEffort?: string;
}

export interface RelayProviderAdapter {
  readonly provider: RelayProvider;
  readonly reasoningEfforts: readonly string[];
  prepare(overrides: RelayModelOverrides): Promise<{ executable: string; args: string[] }>;
  completedAnswer?(stdout: string): string | undefined;
}

/** Builds the native Codex command. The durable runner supplies the prompt through stdin. */
export class CodexRelayAdapter implements RelayProviderAdapter {
  readonly provider = 'codex';
  readonly reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;

  constructor(private readonly resolveBinary = () => resolveRelayBinary('CODEX_BIN', findCodexBinary)) {}

  async prepare({ model, reasoningEffort }: RelayModelOverrides) {
    const executable = await this.resolveBinary();
    if (!executable) throw new RuntimeError('Install the Codex CLI and make it available on PATH to start Relay jobs.');
    // Keep approval, sandbox, and MCP configuration independent of the calling agent.
    const args = ['exec', '--sandbox', 'read-only', '--ignore-user-config', '--disable', 'apps',
      '--ephemeral', '--skip-git-repo-check', '--color', 'never', '-c', 'approval_policy="never"'];
    if (model) args.push('--model', model);
    if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
    args.push('-');
    return { executable, args };
  }
}

/** Keeps Claude's consult route restricted to local file-reading tools. */
export class ClaudeRelayAdapter implements RelayProviderAdapter {
  readonly provider = 'claude';
  readonly reasoningEfforts = ['low', 'medium', 'high', 'max'] as const;

  constructor(private readonly resolveBinary = () => resolveRelayBinary('CLAUDE_BIN', findClaudeBinary)) {}

  async prepare({ model, reasoningEffort }: RelayModelOverrides) {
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

  completedAnswer(stdout: string): string | undefined {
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

async function resolveRelayBinary(variable: 'CODEX_BIN' | 'CLAUDE_BIN',
  discover: () => Promise<string | undefined>): Promise<string | undefined> {
  const override = process.env[variable];
  if (!override) return discover();
  const native = await executablePath(resolve(override), true);
  if (!native || (process.platform === 'win32' && !/\.exe$/i.test(native))) {
    const provider = variable === 'CODEX_BIN' ? 'Codex' : 'Claude';
    throw new RuntimeError(`${variable} must point to an executable ${provider} binary.`);
  }
  return native;
}

export const relayAdapters: ReadonlyMap<RelayProvider, RelayProviderAdapter> =
  new Map<RelayProvider, RelayProviderAdapter>([
    ['codex', new CodexRelayAdapter()],
    ['claude', new ClaudeRelayAdapter()],
  ]);
