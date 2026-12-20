import { errorCodeSuffix, RuntimeError } from './files';

export async function dispatchCompanion(args: readonly string[]): Promise<boolean> {
  const [command, argument] = args;
  if (command === 'watch-quota-resets' && args.length === 1) {
    const { watchQuotaResets } = require('./quota-reset-watcher') as typeof import('./quota-reset-watcher');
    await watchQuotaResets();
    return true;
  }
  if (command === 'deliver-alert' && args.length === 2 && argument) {
    const { deliverDesktopAlert } = require('./alerts/desktop') as typeof import('./alerts/desktop');
    await deliverDesktopAlert(argument);
    return true;
  }
  if (command === 'claude-statusline' && args.length === 1) {
    const { runClaudeStatusline } = require('./claude-statusline') as typeof import('./claude-statusline');
    await runClaudeStatusline();
    return true;
  }
  if (command === 'claude-statusline' && args.length === 2 && argument === 'config') {
    const { claudeStatuslineConfig } = require('./claude-statusline') as typeof import('./claude-statusline');
    process.stdout.write(`${JSON.stringify(await claudeStatuslineConfig(), null, 2)}\n`);
    return true;
  }
  return false;
}

export async function runCompanionCommand(args: readonly string[]): Promise<void> {
  try {
    const handled = await dispatchCompanion(args);
    if (!handled) {
      process.stderr.write('Unknown arguments. Run agentdeck --help for usage.\n');
      process.exitCode = 2;
    }
  } catch (error) {
    const message = error instanceof RuntimeError ? error.message : `AgentDeck could not complete the command${errorCodeSuffix(error)}.`;
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
