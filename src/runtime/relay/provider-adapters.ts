import type { RelayProvider } from '../../shared/relay';
import { resolve } from 'node:path';
import { executablePath } from '../executables';
import { RuntimeError } from '../files';
import { findCodexBinary } from '../sources/codex-login';

export interface RelayModelOverrides {
  model?: string;
  reasoningEffort?: string;
}

export interface RelayProviderAdapter {
  readonly provider: RelayProvider;
  readonly reasoningEfforts: readonly string[];
  prepare(overrides: RelayModelOverrides): Promise<{ executable: string; args: string[] }>;
}

/** Builds the native Codex command. The durable runner supplies the prompt through stdin. */
export class CodexRelayAdapter implements RelayProviderAdapter {
  readonly provider = 'codex';
  readonly reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;

  constructor(private readonly resolveBinary = resolveRelayCodexBinary) {}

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

async function resolveRelayCodexBinary(): Promise<string | undefined> {
  const override = process.env.CODEX_BIN;
  if (!override) return findCodexBinary();
  const native = await executablePath(resolve(override), true);
  if (!native || (process.platform === 'win32' && !/\.exe$/i.test(native))) {
    throw new RuntimeError('CODEX_BIN must point to an executable Codex binary.');
  }
  return native;
}

export const relayAdapters: ReadonlyMap<RelayProvider, RelayProviderAdapter> =
  new Map([['codex', new CodexRelayAdapter()]]);
