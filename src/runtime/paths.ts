import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

// Both the extension and the CLI entry bundle live one level below dist.
export const runtimeDistributionDirectory = resolve(__dirname, '..', 'runtime');

export function codexHome(): string {
  return configuredHome(process.env.CODEX_HOME, join(homedir(), '.codex'));
}

export function claudeHome(): string {
  return claudeHomes()[0];
}

export function claudeHomes(env = process.env, home = homedir(), platform = process.platform): [string, ...string[]] {
  const explicit = claudeConfigDirectories(env);
  const seen = new Set<string>();
  const caseInsensitive = platform === 'win32' || platform === 'darwin';
  const [primary, ...additional] = explicit.filter(path => {
    const key = caseInsensitive ? path.toLowerCase() : path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (primary) return [primary, ...additional];
  // Keep the existing default primary for commands that operate on one profile.
  const override = env.XDG_CONFIG_HOME?.trim() ?? '';
  const xdg = isAbsolute(override) ? resolve(override) : join(home, '.config');
  return [resolve(home, '.claude'), join(xdg, 'claude')];
}

export function claudeMcpConfigPath(env = process.env, home = homedir()): string {
  return join(claudeConfigDirectories(env)[0] ?? home, '.claude.json');
}

function claudeConfigDirectories(env: NodeJS.ProcessEnv): string[] {
  return (env.CLAUDE_CONFIG_DIR ?? '').split(',').map(path => path.trim()).filter(Boolean).map(path => resolve(path));
}

export function useClaudeKeychain(profile: string, platform = process.platform, home = homedir()): boolean {
  return platform === 'darwin' && resolve(profile).toLowerCase() === resolve(home, '.claude').toLowerCase();
}

export function cursorHome(): string {
  return configuredHome(process.env.CURSOR_HOME, join(homedir(), '.cursor'));
}

export function copilotHome(): string {
  return configuredHome(process.env.COPILOT_HOME, join(homedir(), '.copilot'));
}

export function kimiHome(): string {
  return configuredHome(process.env.KIMI_CODE_HOME, join(homedir(), '.kimi-code'));
}

export function antigravityConfigDirectory(): string {
  return configuredHome(process.env.ANTIGRAVITY_CONFIG_DIR, join(homedir(), '.gemini', 'config'));
}

export function antigravityHomes(override = process.env.ANTIGRAVITY_HOME ?? ''): string[] {
  const root = override.trim();
  if (root) return [resolve(root)];
  const gemini = join(homedir(), '.gemini');
  return [join(gemini, 'antigravity'), join(gemini, 'antigravity-cli')];
}

export function antigravityTranscriptHomes(override = process.env.ANTIGRAVITY_HOME ?? ''): string[] {
  const roots = antigravityHomes(override);
  if (!override.trim()) roots.push(join(homedir(), '.gemini', 'antigravity-ide'));
  return roots;
}

export function agentDeckHome(env = process.env): string {
  return configuredHome(env.AGENTDECK_HOME, join(homedir(), '.agentdeck'));
}

export function fleetDir(): string {
  return configuredHome(process.env.FLEET_DIR, join(homedir(), '.fleet'));
}

function configuredHome(override: string | undefined, fallback: string): string {
  return resolve(override?.trim() || fallback);
}
