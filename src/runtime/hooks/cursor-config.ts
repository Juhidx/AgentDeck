import { matchesPosixArguments, matchesWindowsShellArguments, posixQuote, windowsShellCommand } from '../command-line';
import { json, object, RuntimeError } from '../files';
import type { HookChange, HookMode } from './config';
import { cursorEvents } from './cursor';
import { legacyOwner } from './registration';

const legacyOnly = ['beforeShellExecution', 'beforeMCPExecution', 'afterAgentResponse'];

export function planCursorConfig(document: Record<string, unknown>, mode: HookMode, replaceLegacy: boolean, node: string, launcher: string): {
  changes: HookChange[];
  legacy: HookChange[];
  content?: string;
} {
  if (document.version !== undefined && document.version !== 1) throw new RuntimeError('Cursor hook config must use schema version 1.');
  const original = object(document.hooks) ?? {};
  const hooks = { ...original };
  const changes: HookChange[] = [];
  const legacy: HookChange[] = [];

  for (const event of [...cursorEvents, ...legacyOnly]) {
    const managedEvent = cursorEvents.includes(event);
    const args = [launcher, 'hook', 'cursor', event];
    const next = cursorHandlers(original[event], event).filter(handler => {
      const matcher = typeof handler.matcher === 'string' ? { matcher: handler.matcher } : {};
      const previous = legacyOwner(handler, 'cursor');
      if (previous) legacy.push({ action: 'remove', event, ...matcher, owner: previous });
      const owned = managedEvent && ownedCommand(handler, args);
      const removed = owned ? 'AgentDeck' : (mode !== 'remove' && replaceLegacy ? previous : undefined);
      if (!removed) return true;
      changes.push({ action: 'remove', event, ...matcher, owner: removed });
      return false;
    });

    if (mode !== 'remove' && managedEvent) {
      const commandArgs = [node, ...args];
      const command = process.platform === 'win32' ? windowsShellCommand(commandArgs) : commandArgs.map(posixQuote).join(' ');
      next.push({ type: 'command', command, timeout: 5, failClosed: false });
      changes.push({ action: 'add', event, owner: 'AgentDeck' });
    }
    if (next.length > 0 || (Array.isArray(original[event]) && original[event].length === 0)) hooks[event] = next;
    else delete hooks[event];
  }

  if (json(hooks) !== json(original)) return { changes, legacy, content: json({ ...document, version: 1, hooks }) };
  return { changes: [], legacy };
}

function cursorHandlers(value: unknown, event: string): Array<Record<string, unknown>> {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(handler => object(handler) !== undefined)) {
    throw new RuntimeError(`Cursor handlers for ${event} have an unsupported shape.`);
  }
  return value;
}

function ownedCommand(handler: Record<string, unknown>, args: string[]): boolean {
  const command = handler.command;
  return (handler.type === undefined || handler.type === 'command') && typeof command === 'string' &&
    (matchesPosixArguments(command, args) || matchesWindowsShellArguments(command, args));
}
