import { join, parse, resolve } from 'node:path';
import { matchesPosixArguments, posixQuote, powerShellQuote } from '../command-line';
import { RuntimeError } from '../files';
import { claudeHome, codexHome, cursorHome, kimiHome } from '../paths';
import { eventKinds, GroupedHookProvider, HookProvider } from './events';

export interface HookRegistration {
  event: string;
  matcher?: string;
}

export function configPath(provider: HookProvider, workspace?: string): string {
  if (workspace !== undefined) {
    const root = resolve(workspace);
    if (provider !== 'cursor' || root === parse(root).root) throw new RuntimeError('Select a Cursor workspace directory.');
    return join(root, '.cursor', 'hooks.json');
  }
  if (provider === 'cursor') return join(cursorHome(), 'hooks.json');
  if (provider === 'kimi') return join(kimiHome(), 'config.toml');
  return provider === 'codex' ? join(codexHome(), 'hooks.json') : join(claudeHome(), 'settings.json');
}

export function registrations(provider: GroupedHookProvider): HookRegistration[] {
  return Object.keys(eventKinds[provider]).flatMap(event => event === 'Notification'
    ? [{ event, matcher: 'permission_prompt' }, { event, matcher: 'idle_prompt' }]
    : [{ event }]);
}

export function buildHandler(provider: GroupedHookProvider, event: string, node: string, launcher: string): Record<string, unknown> {
  const args = [launcher, 'hook', provider, event];
  const timeout = event === 'SessionEnd' || event === 'Interrupt' ? 3 : 5;
  const background = event === 'UserPromptSubmit' || event === 'PostToolUse' ? { async: true } : {};
  const options = { type: 'command', timeout, ...background };
  if (provider === 'claude') return { ...options, command: node, args };

  const command = posixCommand(node, args);
  if (process.platform !== 'win32') return { ...options, command };
  return { ...options, command, commandWindows: windowsCommand(node, args) };
}

export function isOwnedHandler(handler: Record<string, unknown>, provider: GroupedHookProvider, event: string, launcher: string): boolean {
  if (handler.type !== 'command') return false;
  const args = [launcher, 'hook', provider, event];
  if (provider === 'claude') {
    return typeof handler.command === 'string' && Array.isArray(handler.args) &&
      handler.args.length === args.length && args.every((value, index) => value === (handler.args as unknown[])[index]);
  }
  return typeof handler.command === 'string' && matchesPosixArguments(handler.command, args);
}

function posixCommand(program: string, args: string[]): string {
  return [program, ...args].map(posixQuote).join(' ');
}

function windowsCommand(program: string, args: string[]): string {
  // Current Codex runs Windows command hooks in PowerShell. Use literal arguments and stdin inherited by Node.
  return `& ${[program, ...args].map(powerShellQuote).join(' ')}`;
}

export function legacyOwner(handler: Record<string, unknown>, provider: HookProvider): 'Notifier' | 'Frenemy' | undefined {
  if ((handler.type !== 'command' && !(provider === 'cursor' && handler.type === undefined)) || handler.args !== undefined) return;
  const owner = legacyCommand(handler.command, provider);
  if (handler.commandWindows === undefined || legacyCommand(handler.commandWindows, provider) === owner) return owner;
}

function legacyCommand(command: unknown, provider: HookProvider): 'Notifier' | 'Frenemy' | undefined {
  if (typeof command !== 'string') return;
  // Accept the exact launcher shape used by the inspected Notifier version.
  const notifier = /^"(?:[^"\\]|\\.)+" ("(?:[^"\\]|\\.)+") dispatch (codex|claude|cursor)$/.exec(command);
  if (notifier?.[1] && notifier[2] === provider) {
    try {
      const script = normalizePath(JSON.parse(notifier[1]) as string);
      if (/(?:^|\/)kamalpulaparthi\.notifier-[\w.-]+\/bin\/notifier\.js$/.test(script)) return 'Notifier';
    } catch { /* Unrecognized commands remain in the config. */ }
  }

  if (provider === 'cursor') return;

  const reporter = /^(?:node(?:\.exe)?|'[^'\r\n]+\/node(?:js)?)[' ]* ["']([^"'\r\n]+)["'](?: ([\w ]+))?$/.exec(command);
  if (reporter?.[1]) {
    const script = normalizePath(reporter[1]);
    const name = provider === 'codex' ? 'agent-beat' : 'claude-beat';
    const tail = reporter[2] ?? '';
    const valid = provider === 'codex' ? /^codex(?: (?:beat|done))?$/.test(tail) : /^(?:beat|done|substart|subdone)?$/.test(tail);
    if (valid && new RegExp(`/frenemy/[\\w.-]+/snitch/hooks/${name}\\.mjs$`).test(script)) return 'Frenemy';
  }
}

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/').toLowerCase();
}
