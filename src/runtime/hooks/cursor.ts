import { lstat } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { join, parse, resolve } from 'node:path';
import { AgentEvent } from '../../shared/events';
import { matchesPosixArguments, matchesWindowsShellArguments, posixQuote, windowsShellCommand } from '../command-line';
import { errorCode, json, object, RuntimeError } from '../files';
import { cursorHome } from '../paths';
import { HookChange, HookConfigUpdate, HookPlanContext, JsonHookAdapter } from './adapter';
import { CursorBeatHandler } from './beat-handlers';
import { legacyHookMatcher, LegacyHookMatcher } from './legacy';

export const cursorEvents: readonly string[] = [
  'sessionStart', 'sessionEnd', 'beforeSubmitPrompt', 'postToolUse', 'postToolUseFailure',
  'subagentStart', 'subagentStop', 'stop',
];

const legacyOnlyEvents: readonly string[] = [
  'beforeShellExecution', 'beforeMCPExecution', 'afterAgentResponse',
];

export class CursorHookAdapter extends JsonHookAdapter {
  readonly provider = 'cursor' as const;
  override readonly supportsWorkspace = true;
  private readonly beat = new CursorBeatHandler();

  constructor(private readonly legacyMatcher: LegacyHookMatcher = legacyHookMatcher) {
    super();
  }

  override configPath(workspace?: string): string {
    if (workspace !== undefined) {
      const root = resolve(workspace);
      if (root === parse(root).root) throw new RuntimeError('Select a Cursor workspace directory.');
      return join(root, '.cursor', 'hooks.json');
    }
    return join(cursorHome(), 'hooks.json');
  }

  override async verifyWorkspace(workspace?: string): Promise<void> {
    if (workspace === undefined) return;
    const info = await lstat(workspace).catch(() => undefined);
    if (!info?.isDirectory()) throw new RuntimeError('The selected Cursor workspace must be an existing directory.');
    const cursorDirectory = await lstat(join(workspace, '.cursor')).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    if (cursorDirectory && !cursorDirectory.isDirectory()) {
      throw new RuntimeError('The workspace .cursor path must be a directory.');
    }
  }

  override normalizeEvent(
    name: string,
    input: unknown,
    now?: () => string,
  ): AgentEvent | undefined {
    return this.beat.normalizeEvent(name, input, now);
  }

  override planConfig({ snapshot, mode, replaceLegacy, node, launcher }: HookPlanContext): HookConfigUpdate {
    const document = this.parseJsonDocument(snapshot);
    if (document.version !== undefined && document.version !== 1) {
      throw new RuntimeError('Cursor hook config must use schema version 1.');
    }
    const original = object(document.hooks) ?? {};
    const hooks = { ...original };
    const changes: HookChange[] = [];
    const legacy: HookChange[] = [];

    for (const event of [...cursorEvents, ...legacyOnlyEvents]) {
      const managedEvent = cursorEvents.includes(event);
      const args = this.hookArgs(event, launcher);
      const next = this.handlersFor(original[event], event).filter(handler => {
        const matcher = typeof handler.matcher === 'string' ? { matcher: handler.matcher } : {};
        const previous = this.legacyMatcher.matchHandler(handler, {
          allowMissingType: true,
          matchCommand: command => this.legacyMatcher.matchNotifierCommand(command, 'cursor'),
        });
        if (previous) legacy.push({ action: 'remove', event, ...matcher, owner: previous });
        const owned = managedEvent && this.isOwnedCommand(handler, args);
        const removed = owned ? 'AgentDeck' : (mode !== 'remove' && replaceLegacy ? previous : undefined);
        if (!removed) return true;
        changes.push({ action: 'remove', event, ...matcher, owner: removed });
        return false;
      });

      if (mode !== 'remove' && managedEvent) {
        const commandArgs = [node, ...args];
        const command = process.platform === 'win32'
          ? windowsShellCommand(commandArgs)
          : commandArgs.map(posixQuote).join(' ');
        next.push({ type: 'command', command, timeout: 5, failClosed: false });
        changes.push({ action: 'add', event, owner: 'AgentDeck' });
      }
      if (next.length > 0 || (Array.isArray(original[event]) && original[event].length === 0)) hooks[event] = next;
      else delete hooks[event];
    }

    if (!isDeepStrictEqual(hooks, original)) {
      return { changes, legacy, content: json({ ...document, version: 1, hooks }) };
    }
    return { changes: [], legacy };
  }

  private handlersFor(value: unknown, event: string): Array<Record<string, unknown>> {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new RuntimeError(`Cursor handlers for ${event} have an unsupported shape.`);
    const handlers: Array<Record<string, unknown>> = [];
    for (const handler of value) {
      const record = object(handler);
      if (!record) throw new RuntimeError(`Cursor handlers for ${event} have an unsupported shape.`);
      handlers.push(record);
    }
    return handlers;
  }

  private isOwnedCommand(handler: Record<string, unknown>, args: string[]): boolean {
    const command = handler.command;
    return (handler.type === undefined || handler.type === 'command') && typeof command === 'string' &&
      (matchesPosixArguments(command, args) || matchesWindowsShellArguments(command, args));
  }
}
