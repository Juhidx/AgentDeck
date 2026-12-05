import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { maxRelayPromptBytes, relayModelPattern, type RelayModelOverrides, type RelayProvider } from '../../shared/relay';
import { executablePath, findExecutable, pathDirectories } from '../executables';
import { object, RuntimeError } from '../files';
import { findCodexBinary } from '../sources/codex-login';
import { canonicalDirectory } from './workspace-paths';

export interface RelayProviderAdapter {
  readonly provider: RelayProvider;
  readonly reasoningEfforts: readonly string[];
  /** Byte limits before the adapter adds its own prompt framing. */
  readonly maxPromptBytes?: number;
  readonly maxWritePromptBytes?: number;
  prepare(overrides: RelayModelOverrides, workspace: string): Promise<{ executable: string; args: string[] }>;
  prepareWrite?(overrides: RelayModelOverrides): Promise<{ executable: string; args: string[] }>;
  framePrompt?(prompt: string, stage?: { allowedFiles: readonly string[] }): string;
  completedAnswer?(stdout: string): string | undefined;
}

/** Builds the native Codex command. The durable runner supplies the prompt through stdin. */
export class CodexRelayAdapter implements RelayProviderAdapter {
  readonly provider = 'codex';
  readonly reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;

  constructor(private readonly resolveBinary = () => resolveRelayBinary('CODEX_BIN', findCodexBinary)) {}

  prepare(overrides: RelayModelOverrides, workspace = process.cwd()) {
    return this.command(overrides, false, workspace);
  }

  prepareWrite(overrides: RelayModelOverrides) {
    if (process.platform !== 'win32') throw new RuntimeError('Codex Relay writes require Windows stage verification.');
    return this.command(overrides, true);
  }

  private async command({ model, reasoningEffort }: RelayModelOverrides, staged: boolean, workspace?: string) {
    if ((model !== undefined && !relayModelPattern.test(model)) ||
        (reasoningEffort !== undefined && !this.reasoningEfforts.some(effort => effort === reasoningEffort))) {
      throw new RuntimeError('Invalid Relay model or reasoning effort.');
    }
    const executable = await this.resolveBinary();
    if (!executable) throw new RuntimeError('Install the Codex CLI and make it available on PATH to start Relay jobs.');
    // Keep approval, sandbox, and MCP configuration independent of the calling agent.
    const args = ['exec', '--sandbox', staged ? 'workspace-write' : 'read-only', '--ignore-user-config', '--disable', 'apps',
      '--ephemeral', '--skip-git-repo-check', '--color', 'never', '-c', 'approval_policy="never"',
      '--strict-config', '--disable', 'hooks', '--disable', 'multi_agent',
      '-c', 'project_root_markers=[]', '-c', 'mcp_servers={}'];
    if (workspace !== undefined) {
      // An empty MCP table does not replace nested entries from other layers.
      // Mark this working directory untrusted for the invocation so its project layer stays disabled.
      const directory = await canonicalDirectory(workspace);
      const key = JSON.stringify(directory).replaceAll('\u007f', '\\u007F');
      args.push('-c', `projects={ ${key} = { trust_level = "untrusted" } }`);
    }
    if (staged) {
      // The staged directory is the only project root granted to the native sandbox.
      args.push('--ignore-rules', '-c', 'windows.sandbox="unelevated"',
        '-c', 'sandbox_workspace_write.writable_roots=[]',
        '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
        '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
        '-c', 'sandbox_workspace_write.network_access=false');
    }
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

const copilotConsultGuard = 'Complete only the assigned task using your own tools. Respect the caller\'s file scope. ' +
  'Do not delegate to another agent or invoke MCP tools. Report changed files and verification honestly.';
const copilotPromptPrefix = copilotConsultGuard + '\n\n---\n';
const copilotPromptSuffix = '\n---\n\n' + copilotConsultGuard;

/** Uses the native Copilot CLI in stdin mode with only local reading tools available. */
export class CopilotRelayAdapter implements RelayProviderAdapter {
  readonly provider = 'copilot';
  readonly reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
  readonly maxPromptBytes = maxRelayPromptBytes - Buffer.byteLength(copilotPromptPrefix + copilotPromptSuffix);

  constructor(private readonly resolveBinary = () => resolveRelayBinary('COPILOT_BIN', findCopilotBinary)) {}

  async prepare({ model, reasoningEffort }: RelayModelOverrides) {
    const executable = await this.resolveBinary();
    if (!executable) throw new RuntimeError('Install the standalone GitHub Copilot CLI or set COPILOT_BIN to its executable.');
    const args = ['--silent', '--no-color', '--no-ask-user', '--stream', 'off', '--no-auto-update',
      '--no-custom-instructions', '--disable-builtin-mcps', '--available-tools=view,glob,grep',
      '--deny-tool=write', '--deny-tool=shell', '--deny-tool=url', '--deny-tool=memory'];
    // Keep the installed Frenemy consult settings for the legacy Relay server names.
    for (const server of ['agy', 'codex', 'claude', 'copilot', 'kimi']) args.push('--disable-mcp-server', server);
    if (model) args.push('--model', model);
    if (reasoningEffort) args.push('--reasoning-effort', reasoningEffort);
    return { executable, args };
  }

  framePrompt(prompt: string): string {
    return copilotPromptPrefix + prompt + copilotPromptSuffix;
  }

  completedAnswer(stdout: string): string | undefined {
    return stdout.trim() || undefined;
  }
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

async function findCopilotBinary(): Promise<string | undefined> {
  const directories = pathDirectories();
  if (process.platform !== 'win32') {
    return findExecutable([...directories, join(homedir(), '.local', 'bin')], ['copilot']);
  }
  const standalone = directories.filter(directory => basename(directory).toLowerCase() !== 'copilot-shim');
  if (process.env.LOCALAPPDATA) standalone.push(join(process.env.LOCALAPPDATA, 'GitHubCopilotCLI'));
  const native = await findExecutable(standalone, ['copilot.exe']);
  if (native) return native;
  if (process.arch !== 'x64' && process.arch !== 'arm64') return;
  const packageName = `copilot-win32-${process.arch}`;
  const packages = directories.flatMap(directory => [
    join(directory, 'node_modules', '@github', packageName),
    join(directory, 'node_modules', '@github', 'copilot', 'node_modules', '@github', packageName),
  ]);
  return findExecutable(packages, ['copilot.exe']);
}

const relayExecutableNames = { CODEX_BIN: 'Codex', CLAUDE_BIN: 'Claude', COPILOT_BIN: 'Copilot' } as const;

async function resolveRelayBinary(variable: keyof typeof relayExecutableNames,
  discover: () => Promise<string | undefined>): Promise<string | undefined> {
  const override = process.env[variable];
  if (!override) return discover();
  const native = await executablePath(resolve(override), true);
  if (!native || (process.platform === 'win32' && !/\.exe$/i.test(native))) {
    const provider = relayExecutableNames[variable];
    throw new RuntimeError(`${variable} must point to an executable ${provider} binary.`);
  }
  return native;
}

export const relayAdapters: ReadonlyMap<RelayProvider, RelayProviderAdapter> =
  new Map<RelayProvider, RelayProviderAdapter>([
    ['codex', new CodexRelayAdapter()],
    ['claude', new ClaudeRelayAdapter()],
    ['copilot', new CopilotRelayAdapter()],
  ]);
