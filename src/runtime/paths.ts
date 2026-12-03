import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function codexHome(): string {
  return resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
}

export function claudeHome(): string {
  return resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
}

export function cursorHome(): string {
  return resolve(process.env.CURSOR_HOME || join(homedir(), '.cursor'));
}

export function kimiHome(): string {
  return resolve(process.env.KIMI_CODE_HOME || join(homedir(), '.kimi-code'));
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

export function agentDeckHome(): string {
  return resolve(process.env.AGENTDECK_HOME || join(homedir(), '.agentdeck'));
}

export function fleetDir(): string {
  return resolve(process.env.FLEET_DIR || join(homedir(), '.fleet'));
}
