import type { RelayModelOverrides } from '../../../shared/relay';
import { object, RuntimeError } from '../../files';
import { resolveClaudeCommand } from '../../sources/claude-command';
import { RelayProviderAdapter } from './adapter';
import { claudeEfforts, claudeStageSandbox, cleanupClaudeStageSandbox, prepareClaudeStage } from './claude-stage';

/** Keeps Claude's consult route restricted to local file-reading tools. */
export class ClaudeRelayAdapter extends RelayProviderAdapter {
  readonly provider = 'claude';
  readonly reasoningEfforts = claudeEfforts;

  constructor(private readonly resolveCommand = resolveClaudeCommand,
    private readonly resolveSandbox = claudeStageSandbox) { super(); }

  override async readyForRead(): Promise<boolean> {
    return Boolean(await this.resolveCommand());
  }

  override async supportsWrite(): Promise<boolean> {
    return process.platform === 'win32' && Boolean(await this.resolveSandbox()) &&
      Boolean(await this.resolveCommand().catch(() => undefined));
  }

  override async prepareWrite(overrides: RelayModelOverrides, workspace: string) {
    const sandbox = process.platform === 'win32' && await this.resolveSandbox();
    const claude = await this.resolveCommand();
    if (!sandbox || !claude) throw new RuntimeError('Claude staged writes require the Claude Code CLI and a compatible Codex Windows sandbox.');
    return prepareClaudeStage(claude, sandbox, workspace, this.validateOverrides(overrides));
  }

  override async cleanupRun(directory: string): Promise<void> {
    await cleanupClaudeStageSandbox(directory);
  }

  protected async prepareRead({ model, reasoningEffort }: RelayModelOverrides) {
    const command = await this.resolveCommand();
    if (!command) throw new RuntimeError('Install the Claude Code CLI and make it available on PATH to start Relay jobs.');
    const readTools = 'Read,Glob,Grep';
    const args = [...command.args, '-p', '--output-format', 'json', '--safe-mode', '--restricted', '--no-session-persistence',
      '--tools', readTools, '--allowedTools', readTools, '--disallowedTools', 'mcp__*',
      '--permission-mode', 'dontAsk', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--append-system-prompt', 'Use only your own tools for the assigned task. Do not delegate.'];
    if (model) args.push('--model', model);
    if (reasoningEffort) args.push('--effort', reasoningEffort);
    return { executable: command.executable, args };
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
