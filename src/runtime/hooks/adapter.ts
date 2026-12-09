import { isDeepStrictEqual } from 'node:util';
import { AgentEvent, eventIdentifier } from '../../shared/events';
import { NativeHookProvider } from '../../shared/providers';
import { FileSnapshot, json, object, RuntimeError } from '../files';
import { workspaceLabel } from '../project-label';
import { hookStdoutResponse } from './responses';

export type GroupedHookProvider = 'codex' | 'claude';
export type HookProvider = NativeHookProvider;
export type HookMode = 'plan' | 'apply' | 'remove';
export type LegacyHookOwner = 'Frenemy' | 'Notifier';
export type HookOwner = 'AgentDeck' | LegacyHookOwner;

export interface HookChange {
  action: 'add' | 'remove';
  event: string;
  matcher?: string;
  owner: HookOwner;
}

export interface HookPlan {
  path: string;
  changes: HookChange[];
  legacy: HookChange[];
  notice?: string;
  backup?: string;
}

export interface HookRegistration {
  event: string;
  matcher?: string;
}

export interface HookPlanContext {
  snapshot: FileSnapshot;
  mode: HookMode;
  replaceLegacy: boolean;
  node: string;
  launcher: string;
}

export interface HookConfigUpdate {
  changes: HookChange[];
  legacy: HookChange[];
  content?: string;
  notice?: string;
}

export const COMMON_GROUPED_EVENT_KINDS = {
  SessionStart: 'session.started',
  SessionEnd: 'session.ended',
  UserPromptSubmit: 'agent.active',
  PostToolUse: 'agent.active',
  PermissionRequest: 'agent.needsInput',
  SubagentStart: 'session.started',
  SubagentStop: 'agent.finished',
  Stop: 'agent.finished',
} satisfies Record<string, AgentEvent['kind']>;

/**
 * Abstract base class for provider hook adapters.
 * Concrete subclasses isolate provider-specific config paths, config formats,
 * legacy ownership detection, and event normalization.
 */
export abstract class HookProviderAdapter {
  abstract readonly provider: HookProvider;
  readonly supportsWorkspace: boolean = false;

  abstract configPath(workspace?: string): string;

  async verifyWorkspace(workspace?: string): Promise<void> {
    this.assertWorkspaceSupported(workspace);
  }

  stdoutResponse(eventName: string): string | undefined {
    return hookStdoutResponse(this.provider, eventName);
  }

  inputTimeoutMs(_eventName: string): number {
    return 1500;
  }

  abstract normalizeEvent(eventName: string, input: unknown, now?: () => string): AgentEvent | undefined;

  resolveEvent(event: AgentEvent, _input: unknown): AgentEvent | Promise<AgentEvent> {
    return event;
  }

  abstract planConfig(context: HookPlanContext): HookConfigUpdate;

  protected hookArgs(event: string, launcher: string): string[] {
    return [launcher, 'hook', this.provider, event];
  }

  protected assertWorkspaceSupported(workspace: string | undefined): void {
    if (workspace !== undefined && !this.supportsWorkspace) {
      throw new RuntimeError(`Workspace scope is not supported for ${this.provider} hooks.`);
    }
  }
}

/**
 * Intermediate abstract adapter for JSON-backed hook configuration files.
 */
export abstract class JsonHookAdapter extends HookProviderAdapter {
  protected parseJsonDocument(snapshot: FileSnapshot): Record<string, unknown> {
    if (snapshot.content === null) return {};
    let document: Record<string, unknown> | undefined;
    try {
      document = object(JSON.parse(snapshot.content.toString('utf8').replace(/^\uFEFF/, '')));
    } catch {
      throw new RuntimeError('Hook config contains invalid JSON.');
    }
    if (!document || (Object.hasOwn(document, 'hooks') && !object(document.hooks))) {
      throw new RuntimeError('Hook config must be an object with an optional hooks object.');
    }
    return document;
  }
}

/**
 * Template-method base adapter for grouped JSON hook configs (Codex, Claude Code),
 * where each event maps to an array of `{ matcher?, hooks: [...] }` groups.
 */
export abstract class GroupedJsonHookAdapter extends JsonHookAdapter {
  abstract override readonly provider: GroupedHookProvider;
  protected abstract readonly eventKinds: Readonly<Record<string, AgentEvent['kind']>>;

  protected registrations(): HookRegistration[] {
    return Object.keys(this.eventKinds).map(event => ({ event }));
  }

  protected abstract buildHandler(event: string, node: string, launcher: string): Record<string, unknown>;

  protected abstract isOwnedHandler(handler: Record<string, unknown>, event: string, launcher: string): boolean;

  protected abstract detectLegacyOwner(handler: Record<string, unknown>): LegacyHookOwner | undefined;

  protected planNotice(_mode: HookMode, _changed: boolean): string | undefined {
    return undefined;
  }

  protected refineEvent(event: AgentEvent, _payload: Record<string, unknown>): AgentEvent | undefined {
    return event;
  }

  protected baseHandlerOptions(event: string): Record<string, unknown> {
    const timeout = event === 'SessionEnd' || event === 'Interrupt' ? 3 : 5;
    const background = event === 'UserPromptSubmit' || event === 'PostToolUse' ? { async: true } : {};
    return { type: 'command', timeout, ...background };
  }

  override normalizeEvent(
    name: string,
    input: unknown,
    now: () => string = () => new Date().toISOString(),
  ): AgentEvent | undefined {
    const payload = object(input);
    const kind = Object.hasOwn(this.eventKinds, name) ? this.eventKinds[name] : undefined;
    if (!kind || payload?.hook_event_name !== name) return;

    const sessionId = eventIdentifier(payload.session_id);
    if (!sessionId) return;

    const initial: AgentEvent = {
      provider: this.provider,
      kind,
      sourceEvent: name,
      occurredAt: now(),
      sessionId,
    };
    const event = this.refineEvent(initial, payload);
    if (!event) return;
    const projectLabel = workspaceLabel(payload.cwd);
    if (projectLabel) event.projectLabel = projectLabel;

    const turnId = eventIdentifier(payload.turn_id);
    if (turnId) event.turnId = turnId;
    const toolCallId = eventIdentifier(payload.tool_use_id) ?? eventIdentifier(payload.call_id);
    if (toolCallId) event.toolCallId = toolCallId;
    if (name === 'SubagentStart' || name === 'SubagentStop') {
      const agentId = eventIdentifier(payload.agent_id);
      if (!agentId || sessionId === agentId) return;
      event.sessionId = agentId;
      event.parentSessionId = sessionId;
    }
    return event;
  }

  override planConfig({ snapshot, mode, replaceLegacy, node, launcher }: HookPlanContext): HookConfigUpdate {
    const document = this.parseJsonDocument(snapshot);
    const oldHooks = object(document.hooks) ?? {};
    const hooks = { ...oldHooks };
    const specs = this.registrations();
    const changes: HookChange[] = [];
    const legacy: HookChange[] = [];

    for (const event of new Set(specs.map(spec => spec.event))) {
      const missing = new Set(specs.filter(spec => spec.event === event).map(spec => spec.matcher));
      const next = this.existingGroups(oldHooks[event], event).flatMap(group => {
        const matcher = typeof group.matcher === 'string' ? { matcher: group.matcher } : {};
        const handlers = group.hooks.flatMap(handler => {
          const owned = this.isOwnedHandler(handler, event, launcher);
          if (owned && mode !== 'remove' && missing.delete(matcher.matcher)) {
            const desired = this.buildHandler(event, node, launcher);
            if (isDeepStrictEqual(handler, desired)) return [handler];
            changes.push({ action: 'remove', event, ...matcher, owner: 'AgentDeck' },
              { action: 'add', event, ...matcher, owner: 'AgentDeck' });
            return [desired];
          }
          const previous = this.detectLegacyOwner(handler);
          if (previous) legacy.push({ action: 'remove', event, ...matcher, owner: previous });
          const removed = owned ? 'AgentDeck' : (replaceLegacy && mode !== 'remove' ? previous : undefined);
          if (removed) {
            changes.push({ action: 'remove', event, ...matcher, owner: removed });
            return [];
          }
          return [handler];
        });
        if (isDeepStrictEqual(handlers, group.hooks)) return [group];
        if (handlers.length === 0 && Object.keys(group).every(key => key === 'hooks' || key === 'matcher')) return [];
        return [{ ...group, hooks: handlers }];
      });

      if (mode !== 'remove') {
        for (const value of missing) {
          const matcher = value === undefined ? {} : { matcher: value };
          next.push({ ...matcher, hooks: [this.buildHandler(event, node, launcher)] });
          changes.push({ action: 'add', event, owner: 'AgentDeck', ...matcher });
        }
      }
      if (next.length > 0 || (Array.isArray(oldHooks[event]) && oldHooks[event].length === 0)) hooks[event] = next;
      else delete hooks[event];
    }

    const changed = !isDeepStrictEqual(hooks, oldHooks);
    const notice = this.planNotice(mode, changed);
    const result: HookConfigUpdate = { changes: changed ? changes : [], legacy };
    if (changed) result.content = json({ ...document, hooks });
    if (notice !== undefined) result.notice = notice;
    return result;
  }

  private existingGroups(value: unknown, event: string): Array<Record<string, unknown> & { hooks: Array<Record<string, unknown>> }> {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new RuntimeError(`Hook groups for ${event} have an unsupported shape.`);
    const groups: Array<Record<string, unknown> & { hooks: Array<Record<string, unknown>> }> = [];
    for (const entry of value) {
      const group = object(entry);
      if (!group || !Array.isArray(group.hooks)) throw new RuntimeError(`Hook groups for ${event} have an unsupported shape.`);
      const handlers: Array<Record<string, unknown>> = [];
      for (const handler of group.hooks) {
        const record = object(handler);
        if (!record) throw new RuntimeError(`Hook groups for ${event} have an unsupported shape.`);
        handlers.push(record);
      }
      groups.push({ ...group, hooks: handlers });
    }
    return groups;
  }
}
