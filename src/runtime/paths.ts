import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function codexHome(): string {
  return resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
}

export function claudeHome(): string {
  return resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
}

export function agentDeckHome(): string {
  return resolve(process.env.AGENTDECK_HOME || join(homedir(), '.agentdeck'));
}
