import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { maxRelayPromptBytes, type RelayModelOverrides } from '../../../shared/relay';
import { findExecutable, pathDirectories } from '../../executables';
import { RuntimeError } from '../../files';
import { copilotNotifyCommand, copilotNotifyServer } from '../copilot-notify';
import { canonicalDirectory } from '../workspace-paths';
import { RelayProviderAdapter } from './adapter';
import { resolveRelayBinary } from './executable';
import { tryInstalledLauncher } from './worker-support';

const copilotConsultGuard = 'Complete only the assigned task using your own tools. Respect the caller\'s file scope. ' +
  'Do not delegate or invoke MCP tools except AgentDeck notify, if available. ' +
  'Use notify only to report completion, failure, or required input without private text. Report changed files and verification honestly.';
const copilotPromptPrefix = copilotConsultGuard + '\n\n---\n';
const copilotPromptSuffix = '\n---\n\n' + copilotConsultGuard;

/** Uses the native Copilot CLI in stdin mode with only local reading tools available. */
export class CopilotRelayAdapter extends RelayProviderAdapter {
  readonly provider = 'copilot';
  readonly reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
  override readonly maxPromptBytes = maxRelayPromptBytes - Buffer.byteLength(copilotPromptPrefix + copilotPromptSuffix);

  constructor(private readonly resolveBinary = () => resolveRelayBinary('COPILOT_BIN', findCopilotBinary)) { super(); }

  override async readyForRead(): Promise<boolean> {
    return Boolean(await this.resolveBinary());
  }

  protected async prepareRead({ model, reasoningEffort }: RelayModelOverrides, workspace: string) {
    const executable = await this.resolveBinary();
    if (!executable) throw new RuntimeError('Install the standalone GitHub Copilot CLI or set COPILOT_BIN to its executable.');
    const root = await canonicalDirectory(workspace);
    const notify = await notifyRegistration(root).catch(() => undefined);
    const availableTools = notify ? `view,glob,grep,mcp__${copilotNotifyServer}__notify` : 'view,glob,grep';
    const args = ['--silent', '--no-color', '--no-ask-user', '--stream', 'off', '--no-auto-update',
      '--no-custom-instructions', '--disable-builtin-mcps', '--disallow-temp-dir', `--available-tools=${availableTools}`,
      '--deny-tool=write', '--deny-tool=shell', '--deny-tool=url', '--deny-tool=memory'];
    // Keep the installed Frenemy consult settings for the legacy Relay server names.
    for (const server of ['agy', 'codex', 'claude', 'copilot', 'kimi']) args.push('--disable-mcp-server', server);
    if (notify) args.push('--additional-mcp-config', notify, `--allow-tool=${copilotNotifyServer}(notify)`);
    if (model) args.push('--model', model);
    if (reasoningEffort) args.push('--reasoning-effort', reasoningEffort);
    return { executable, args };
  }

  override framePrompt(prompt: string): string {
    return copilotPromptPrefix + prompt + copilotPromptSuffix;
  }

  override completedAnswer(stdout: string): string | undefined {
    return stdout.trim() || undefined;
  }
}

async function notifyRegistration(workspace: string): Promise<string | undefined> {
  const installed = await tryInstalledLauncher();
  if (!installed) return;
  return JSON.stringify({
    mcpServers: {
      [copilotNotifyServer]: {
        type: 'local', command: installed.node, args: [installed.launcher, copilotNotifyCommand, workspace], tools: ['notify'],
      },
    },
  });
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
