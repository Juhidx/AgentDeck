import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hookStdoutResponse } from './hooks/responses';

const runtime = join(__dirname, 'runtime');
const args = process.argv.slice(2);
const [command, provider, event] = args;

try {
  const { release } = JSON.parse(readFileSync(join(runtime, 'current.json'), 'utf8')) as { release: string };
  if (!/^[a-f0-9]{64}$/.test(release)) throw new Error('Invalid runtime release');
  // The registered launcher stays put while the pointer selects a complete runtime release.
  process.env.AGENTDECK_HOME = __dirname;
  const distribution = join(runtime, 'releases', release, 'dist', 'runtime');
  const hookModule = join(distribution, 'hook-dispatch.js');
  const companionModule = join(distribution, 'companion-dispatch.js');
  if (command === 'hook' && args.length === 3 && provider !== undefined && event !== undefined && existsSync(hookModule)) {
    const { dispatchHook } = require(hookModule) as typeof import('./hooks/dispatch');
    void dispatchHook(provider, event).catch(respondOnFailure);
  } else if (isCompanionCommand(command, args) && existsSync(companionModule)) {
    const { runCompanionCommand } = require(companionModule) as typeof import('./companion-dispatch');
    void runCompanionCommand(args);
  } else {
    // Older releases may still be selected while a launcher is being upgraded.
    require(join(distribution, 'cli.js'));
  }
} catch {
  respondOnFailure();
}

function isCompanionCommand(command: string | undefined, args: readonly string[]): boolean {
  if (command === 'watch-quota-resets') return args.length === 1;
  if (command === 'deliver-alert') return args.length === 2 && Boolean(args[1]);
  if (command === 'claude-statusline') return args.length === 1 || (args.length === 2 && args[1] === 'config');
  return false;
}

function respondOnFailure(): void {
  if (command === 'hook') {
    if (provider === undefined || event === undefined) return;
    const response = hookStdoutResponse(provider, event);
    if (response !== undefined) process.stdout.write(response + '\n');
  } else {
    process.stderr.write('AgentDeck could not load its installed runtime. Run agentdeck runtime install again.\n');
    process.exitCode = 1;
  }
}
