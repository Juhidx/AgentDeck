import { join } from 'node:path';
import { RuntimeError } from '../files';
import { claudeHome, codexHome } from '../paths';
import { eventKinds, HookProvider } from './events';

export interface HookRegistration {
  event: string;
  matcher?: string;
}

export function configPath(provider: HookProvider): string {
  return provider === 'codex' ? join(codexHome(), 'hooks.json') : join(claudeHome(), 'settings.json');
}

export function registrations(provider: HookProvider): HookRegistration[] {
  return Object.keys(eventKinds[provider]).flatMap(event => event === 'Notification'
    ? [{ event, matcher: 'permission_prompt' }, { event, matcher: 'idle_prompt' }]
    : [{ event }]);
}

export function buildHandler(provider: HookProvider, event: string, node: string, launcher: string): Record<string, unknown> {
  const args = [launcher, 'hook', provider, event];
  const timeout = event === 'SessionEnd' || event === 'Interrupt' ? 3 : 5;
  const background = event === 'UserPromptSubmit' || event === 'PostToolUse' ? { async: true } : {};
  const options = { type: 'command', timeout, ...background };
  if (provider === 'claude') return { ...options, command: node, args };

  const command = posixCommand(node, args);
  if (process.platform !== 'win32') return { ...options, command };
  return { ...options, command, commandWindows: windowsCommand(node, args) };
}

export function isOwnedHandler(handler: Record<string, unknown>, provider: HookProvider, event: string, launcher: string): boolean {
  if (handler.type !== 'command') return false;
  const args = [launcher, 'hook', provider, event];
  if (provider === 'claude') {
    return typeof handler.command === 'string' && Array.isArray(handler.args) &&
      handler.args.length === args.length && args.every((value, index) => value === (handler.args as unknown[])[index]);
  }
  if (typeof handler.command !== 'string') return false;
  const suffix = ` ${args.map(posixQuote).join(' ')}`;
  return handler.command.endsWith(suffix) && /^'(?:[^'\r\n]|'\\'')+'$/.test(handler.command.slice(0, -suffix.length));
}

function posixCommand(program: string, args: string[]): string {
  return [program, ...args].map(posixQuote).join(' ');
}

function posixQuote(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new RuntimeError('A hook executable path contains an unsupported control character.');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function windowsCommand(program: string, args: string[]): string {
  // Current Codex runs Windows command hooks in PowerShell. Use literal arguments and stdin inherited by Node.
  return `& ${[program, ...args].map(value => `'${value.replaceAll("'", "''")}'`).join(' ')}`;
}

export function legacyOwner(handler: Record<string, unknown>, provider: HookProvider): 'Notifier' | 'Frenemy' | undefined {
  if (handler.type !== 'command' || handler.args !== undefined) return;
  const owner = legacyCommand(handler.command, provider);
  if (handler.commandWindows === undefined || legacyCommand(handler.commandWindows, provider) === owner) return owner;
}

function legacyCommand(command: unknown, provider: HookProvider): 'Notifier' | 'Frenemy' | undefined {
  if (typeof command !== 'string') return;
  // Accept the exact launcher shape used by the inspected Notifier version.
  const notifier = /^"(?:[^"\\]|\\.)+" ("(?:[^"\\]|\\.)+") dispatch (codex|claude)$/.exec(command);
  if (notifier?.[1] && notifier[2] === provider) {
    try {
      const script = normalizePath(JSON.parse(notifier[1]) as string);
      if (/(?:^|\/)kamalpulaparthi\.notifier-[\w.-]+\/bin\/notifier\.js$/.test(script)) return 'Notifier';
    } catch { /* Unrecognized commands remain in the config. */ }
  }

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
