import { lstat } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { join, parse, resolve } from 'node:path';
import { AgentEvent, eventIdentifier } from '../../shared/events';
import { matchesPosixArguments, matchesWindowsShellArguments, posixQuote, windowsShellCommand } from '../command-line';
import { errorCode, hash, json, object, RuntimeError } from '../files';
import { cursorHome } from '../paths';
import { workspaceLabel } from '../project-label';
import { HookChange, HookConfigUpdate, HookPlanContext, JsonHookAdapter } from './adapter';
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

  override stdoutResponse(event: string): string | undefined {
    // Leave beforeSubmitPrompt output empty so Cursor can retain another handler's decision.
    if (event === 'subagentStart') return '{"permission":"allow"}';
    if (event === 'stop' || event === 'subagentStop') return '{}';
  }

  override normalizeEvent(
    name: string,
    input: unknown,
    now: () => string = () => new Date().toISOString(),
  ): AgentEvent | undefined {
    const payload = object(input);
    if (payload?.hook_event_name !== name) return;

    const subagent = name === 'subagentStart' || name === 'subagentStop';
    const conversation = eventIdentifier(payload.conversation_id) ?? eventIdentifier(payload.session_id);
    const parent = subagent ? (eventIdentifier(payload.parent_conversation_id) ?? conversation) : undefined;
    const sessionId = subagent ? this.subagentIdentity(payload, parent) : conversation;
    const kind = this.eventKind(name, payload);
    if (!sessionId || !kind || (subagent && (!parent || parent === sessionId))) return;

    const event: AgentEvent = {
      provider: this.provider,
      kind,
      sourceEvent: name,
      occurredAt: now(),
      sessionId,
    };
    if (parent) event.parentSessionId = parent;
    const roots = payload.workspace_roots;
    const projectLabel = workspaceLabel(Array.isArray(roots) && roots.length === 1 ? roots[0] : payload.cwd);
    if (projectLabel) event.projectLabel = projectLabel;
    const email = payload.user_email;
    if (typeof email === 'string' && email.length <= 254 &&
        /^[a-z\d][a-z\d._%+-]{0,63}@[a-z\d][a-z\d.-]*\.[a-z\d]{2,63}$/i.test(email)) {
      event.accountLabel = `${email.charAt(0).toLowerCase()}…@…`;
    }
    const generation = eventIdentifier(payload.generation_id);
    const toolCallId = eventIdentifier(payload.tool_use_id) ?? eventIdentifier(payload.tool_call_id);
    if (generation) event.turnId = generation;
    if (toolCallId) event.toolCallId = toolCallId;
    return event;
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

  private subagentIdentity(payload: Record<string, unknown>, parent: string | undefined): string | undefined {
    const explicit = eventIdentifier(payload.subagent_id);
    if (explicit) return explicit;
    const path = payload.agent_transcript_path;
    // Some Cursor stop payloads identify a subagent only through its transcript path. Persist an opaque ID.
    if (parent && typeof path === 'string' && path.length > 0 && path.length <= 4096) {
      return `subagent:${hash(JSON.stringify([parent, path.replaceAll('\\', '/')]))}`;
    }
  }

  private eventKind(name: string, payload: Record<string, unknown>): AgentEvent['kind'] | undefined {
    switch (name) {
      case 'sessionStart': case 'subagentStart': return 'session.started';
      case 'sessionEnd': return 'session.ended';
      case 'beforeSubmitPrompt': case 'postToolUse': return 'agent.active';
      case 'postToolUseFailure': return payload.is_interrupt === true ? undefined : 'tool.failed';
      case 'stop': case 'subagentStop':
        if (payload.status === 'completed') return 'agent.finished';
        if (payload.status === 'error') return 'agent.failed';
        if (payload.status === 'aborted') return 'agent.interrupted';
    }
  }
}
