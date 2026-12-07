import type { RelayModelOverrides } from '../../../shared/relay';
import { RuntimeError } from '../../files';
import { findCodexBinary } from '../../sources/codex-login';
import { canonicalDirectory } from '../workspace-paths';
import { RelayProviderAdapter } from './adapter';
import { resolveRelayBinary } from './executable';

/** Builds the native Codex command. The durable runner supplies the prompt through stdin. */
export class CodexRelayAdapter extends RelayProviderAdapter {
  readonly provider = 'codex';
  readonly reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;

  constructor(private readonly resolveBinary = () => resolveRelayBinary('CODEX_BIN', findCodexBinary)) { super(); }

  override async readyForRead(): Promise<boolean> {
    return Boolean(await this.resolveBinary());
  }

  protected prepareRead(overrides: RelayModelOverrides, workspace: string) {
    return this.command(overrides, false, workspace);
  }

  override async prepareWrite(overrides: RelayModelOverrides) {
    if (process.platform !== 'win32') throw new RuntimeError('Codex Relay writes require Windows stage verification.');
    return this.command(this.validateOverrides(overrides), true);
  }

  private async command({ model, reasoningEffort }: RelayModelOverrides, staged: boolean, workspace?: string) {
    const executable = await this.resolveBinary();
    if (!executable) throw new RuntimeError('Install the Codex CLI and make it available on PATH to start Relay jobs.');
    // Keep approval, sandbox, and MCP configuration independent of the calling agent.
    const args = ['exec', '--sandbox', staged ? 'workspace-write' : 'read-only', '--ignore-user-config', '--ignore-rules',
      '--disable', 'apps', '--ephemeral', '--skip-git-repo-check', '--color', 'never', '-c', 'approval_policy="never"',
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
      args.push('-c', 'windows.sandbox="unelevated"',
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
