import { posixQuote, windowsShellCommand } from './command-line';
import { normalizeClaudeStatusline, saveClaudeQuotas } from './claude-quotas';
import { RuntimeError } from './files';
import { readStdinJson } from './input';
import { installedRuntime, launcherPath } from './install';
import { agentDeckHome, claudeHome } from './paths';
import { startQuotaResetWatcher } from './quota-reset-watcher';
import { rememberQuotaResets } from './quota-resets';

export async function runClaudeStatusline(): Promise<void> {
  const reading = normalizeClaudeStatusline(await readStdinJson(512 * 1024).catch(() => undefined));
  const parts = ['Claude Code'];
  for (const window of reading?.windows ?? []) {
    parts.push(`${window.kind === 'primary' ? '5h' : '7d'} ${Math.round(window.usedPercent)}%`);
  }
  if (reading?.context) parts.push(`Context ${Math.round(reading.context.usedPercent)}%`);
  process.stdout.write(`${parts.join(' | ')}\n`);
  if (!reading) return;

  const home = agentDeckHome();
  const profile = claudeHome();
  try {
    const saved = await saveClaudeQuotas(reading, home, profile);
    if (saved && reading.windows.length > 0) {
      const { provider, status, observedAt, windows } = reading;
      await rememberQuotaResets({ provider, status, observedAt, windows }, profile, home);
    }
    await startQuotaResetWatcher(home);
  } catch {
    // A runtime write error should leave Claude's terminal status line usable.
  }
}

export async function claudeStatuslineConfig(): Promise<{ statusLine: { type: 'command'; command: string } }> {
  const runtime = await installedRuntime();
  if (!runtime) throw new RuntimeError('Run agentdeck runtime install to create the Claude status line command.');
  const args = [runtime.node, launcherPath(), 'claude-statusline'];
  const command = process.platform === 'win32' ? windowsShellCommand(args) : args.map(posixQuote).join(' ');
  return { statusLine: { type: 'command', command } };
}
