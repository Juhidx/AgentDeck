import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { maxRelayPromptBytes, type RelayModelOverrides } from '../../../shared/relay';
import { findExecutable, pathDirectories } from '../../executables';
import { RuntimeError } from '../../files';
import { RelayProviderAdapter } from './adapter';
import { resolveRelayBinary } from './executable';

const copilotConsultGuard = 'Complete only the assigned task using your own tools. Respect the caller\'s file scope. ' +
  'Do not delegate to another agent or invoke MCP tools. Report changed files and verification honestly.';
const copilotPromptPrefix = copilotConsultGuard + '\n\n---\n';
const copilotPromptSuffix = '\n---\n\n' + copilotConsultGuard;

/** Uses the native Copilot CLI in stdin mode with only local reading tools available. */
export class CopilotRelayAdapter extends RelayProviderAdapter {
  readonly provider = 'copilot';
  readonly reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
  override readonly maxPromptBytes = maxRelayPromptBytes - Buffer.byteLength(copilotPromptPrefix + copilotPromptSuffix);

  constructor(private readonly resolveBinary = () => resolveRelayBinary('COPILOT_BIN', findCopilotBinary)) { super(); }

  protected async prepareRead({ model, reasoningEffort }: RelayModelOverrides) {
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

  override framePrompt(prompt: string): string {
    return copilotPromptPrefix + prompt + copilotPromptSuffix;
  }

  override completedAnswer(stdout: string): string | undefined {
    return stdout.trim() || undefined;
  }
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
