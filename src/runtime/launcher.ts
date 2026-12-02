import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const runtime = join(__dirname, 'runtime');
const [command, provider, event] = process.argv.slice(2);

try {
  const { release } = JSON.parse(readFileSync(join(runtime, 'current.json'), 'utf8')) as { release: string };
  if (!/^[a-f0-9]{64}$/.test(release)) throw new Error('Invalid runtime release');
  // The registered launcher stays put while the pointer selects a complete runtime release.
  process.env.AGENTDECK_HOME = __dirname;
  require(join(runtime, 'releases', release, 'dist', 'runtime', 'cli.js'));
} catch {
  if (command === 'hook') {
    if (provider === 'codex' && (event === 'Stop' || event === 'SubagentStop')) process.stdout.write('{}\n');
    if (provider === 'antigravity' && event === 'PostToolUse') process.stdout.write('{}\n');
    if (provider === 'cursor') {
      // This fallback is self-contained because the selected runtime could not be loaded.
      if (event === 'subagentStart') process.stdout.write('{"permission":"allow"}\n');
      if (event === 'stop' || event === 'subagentStop') process.stdout.write('{}\n');
    }
  } else {
    process.stderr.write('AgentDeck could not load its installed runtime. Run agentdeck runtime install again.\n');
    process.exitCode = 1;
  }
}
