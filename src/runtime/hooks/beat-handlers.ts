import { AgentEvent, eventIdentifier } from '../../shared/events';
import { NativeHookProvider } from '../../shared/providers';
import { hash, object, RuntimeError } from '../files';
import { agentDeckHome } from '../paths';
import { workspaceLabel } from '../project-label';
import { readSessionEvents } from '../session-store';
import type { readAntigravityStopIdentity } from '../sources/antigravity-transcripts';
import { hookStdoutResponse } from './responses';

export type GroupedHookProvider = 'codex' | 'claude';
export type HookProvider = NativeHookProvider;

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

export const CODEX_EVENT_KINDS = {
  ...COMMON_GROUPED_EVENT_KINDS,
  Interrupt: 'agent.interrupted',
} as const;

export const CLAUDE_EVENT_KINDS = {
  ...COMMON_GROUPED_EVENT_KINDS,
  Notification: 'agent.needsInput',
  StopFailure: 'agent.failed',
  PostToolUseFailure: 'tool.failed',
} as const;

export const KIMI_EVENT_KINDS: Readonly<Record<string, AgentEvent['kind']>> = {
  SessionStart: 'session.started', SessionEnd: 'session.ended',
  UserPromptSubmit: 'agent.active', TurnStarted: 'agent.active', PostToolUse: 'agent.active',
  PostToolUseFailure: 'tool.failed', PermissionRequest: 'agent.needsInput', PermissionResult: 'agent.active',
  Stop: 'agent.finished', StopFailure: 'agent.failed', Interrupt: 'agent.interrupted',
  SubagentStart: 'session.started', SubagentStop: 'agent.finished',
};

/**
 * Lightweight hot-path contract used by hook beat dispatchers without pulling
 * config migration, TOML/JSON parsers, or legacy hook matchers into the bundle.
 */
export interface HookBeatHandler {
  readonly provider: HookProvider;
  stdoutResponse(eventName: string): string | undefined;
  inputTimeoutMs(eventName: string): number;
  normalizeEvent(eventName: string, input: unknown, now?: () => string): AgentEvent | undefined;
  resolveEvent(event: AgentEvent, input: unknown): AgentEvent | Promise<AgentEvent>;
}

export abstract class BaseHookBeatHandler implements HookBeatHandler {
  abstract readonly provider: HookProvider;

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
}

export abstract class GroupedHookBeatHandler extends BaseHookBeatHandler {
  abstract override readonly provider: GroupedHookProvider;
  abstract readonly eventKinds: Readonly<Record<string, AgentEvent['kind']>>;

  protected refineEvent(event: AgentEvent, _payload: Record<string, unknown>): AgentEvent | undefined {
    return event;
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
}

export class CodexBeatHandler extends GroupedHookBeatHandler {
  readonly provider = 'codex' as const;
  readonly eventKinds = CODEX_EVENT_KINDS;

  override inputTimeoutMs(eventName: string): number {
    return eventName === 'SessionEnd' || eventName === 'Interrupt' ? 1000 : super.inputTimeoutMs(eventName);
  }
}

export class ClaudeBeatHandler extends GroupedHookBeatHandler {
  readonly provider = 'claude' as const;
  readonly eventKinds = CLAUDE_EVENT_KINDS;

  protected override refineEvent(event: AgentEvent, payload: Record<string, unknown>): AgentEvent | undefined {
    if (event.sourceEvent !== 'Notification') return event;
    if (payload.notification_type === 'idle_prompt') {
      event.kind = 'agent.idle';
      return event;
    }
    return payload.notification_type === 'permission_prompt' ? event : undefined;
  }
}

export class AntigravityBeatHandler extends BaseHookBeatHandler {
  readonly provider = 'antigravity' as const;

  constructor(private readonly readStopIdentity?: typeof readAntigravityStopIdentity) {
    super();
  }

  override async resolveEvent(event: AgentEvent, input: unknown): Promise<AgentEvent> {
    if (event.sourceEvent !== 'Stop' || event.turnId) return event;
    const payload = object(input);
    const execution = sequence(payload?.executionNum);
    if (execution === undefined) return event;
    const prompt = typeof payload?.lastUserInput === 'string' ? payload.lastUserInput : undefined;
    if (!prompt?.trim()) return event;
    const transcript = typeof payload?.transcriptPath === 'string' ? payload.transcriptPath : undefined;
    const readIdentity = this.readStopIdentity ?? (await import('../sources/antigravity-transcripts.js')).readAntigravityStopIdentity;
    const identity = await readIdentity(event.sessionId, execution, prompt, transcript).catch(() => undefined);
    if (!identity) return event;
    // A newer model invocation can precede a transcript flush when the user
    // resubmits the same prompt. Include the observed invocation when available.
    const history = await readSessionEvents(event, agentDeckHome()).catch(() => []);
    let invocation: AgentEvent | undefined;
    for (const entry of history) {
      if (entry.sourceEvent === 'PreInvocation' && entry.toolCallId && entry.occurredAt <= event.occurredAt &&
          (!invocation || entry.occurredAt >= invocation.occurredAt)) invocation = entry;
    }
    return { ...event, dedupeId: invocation ? `${identity}:${invocation.toolCallId}` : identity };
  }

  override normalizeEvent(
    name: string,
    input: unknown,
    now: () => string = () => new Date().toISOString(),
  ): AgentEvent | undefined {
    const payload = object(input);
    const sessionId = eventIdentifier(payload?.conversationId);
    if (!payload || !sessionId || (payload.hookEventName !== undefined && payload.hookEventName !== name)) return;
    const tool = object(payload.toolCall);
    const failed = typeof payload.error === 'string' && payload.error.trim().length > 0;
    let kind: AgentEvent['kind'];
    switch (name) {
      case 'PreInvocation': if (tool) return; kind = 'agent.active'; break;
      case 'PostToolUse': if (!tool) return; kind = failed ? 'tool.failed' : 'agent.active'; break;
      case 'Stop':
        if (tool || payload.fullyIdle === false) return;
        if (payload.terminationReason === 'USER_CANCELED') kind = 'agent.interrupted';
        else kind = failed || payload.terminationReason === 'ERROR' ? 'agent.failed' : 'agent.finished';
        break;
      default: return;
    }

    const event: AgentEvent = { provider: this.provider, kind, sourceEvent: name, occurredAt: now(), sessionId };
    const roots = payload.workspacePaths;
    const projectLabel = workspaceLabel(Array.isArray(roots) && roots.length === 1 ? roots[0] : payload.cwd);
    if (projectLabel) event.projectLabel = projectLabel;
    const turnId = eventIdentifier(payload.turnId);
    if (turnId) event.turnId = turnId;
    if (name === 'PostToolUse') {
      const step = sequence(payload.stepIdx);
      const toolCallId = eventIdentifier(tool?.id) ?? (step === undefined ? undefined : `step:${step}`);
      if (toolCallId) event.toolCallId = toolCallId;
    }
    if (name === 'PreInvocation') {
      const step = sequence(payload.initialNumSteps);
      const invocation = sequence(payload.invocationNum);
      if (invocation !== undefined) event.startsTurn = invocation === 0;
      if (step !== undefined && invocation !== undefined) event.toolCallId = `invocation:${step}:${invocation}`;
    }
    return event;
  }
}

export class CursorBeatHandler extends BaseHookBeatHandler {
  readonly provider = 'cursor' as const;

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

export class KimiBeatHandler extends BaseHookBeatHandler {
  readonly provider = 'kimi' as const;

  override normalizeEvent(
    name: string,
    input: unknown,
    now: () => string = () => new Date().toISOString(),
  ): AgentEvent | undefined {
    const payload = object(input);
    const kind = Object.hasOwn(KIMI_EVENT_KINDS, name) ? KIMI_EVENT_KINDS[name] : undefined;
    if (!kind || payload?.hook_event_name !== name) return;

    const conversation = eventIdentifier(payload.session_id);
    const subagent = name === 'SubagentStart' || name === 'SubagentStop';
    const parent = subagent ? (eventIdentifier(payload.parent_session_id) ?? conversation) : undefined;
    const sessionId = subagent ? (eventIdentifier(payload.subagent_id) ?? eventIdentifier(payload.agent_id)) : conversation;
    if (!sessionId || (subagent && (!parent || parent === sessionId))) return;

    const event: AgentEvent = {
      provider: this.provider,
      kind,
      sourceEvent: name,
      occurredAt: now(),
      sessionId,
    };
    if (parent) event.parentSessionId = parent;
    const projectLabel = workspaceLabel(payload.cwd);
    if (projectLabel) event.projectLabel = projectLabel;
    const turnId = eventIdentifier(payload.turn_id);
    const toolCallId = eventIdentifier(payload.tool_call_id) ?? eventIdentifier(payload.tool_use_id) ?? eventIdentifier(payload.request_id);
    if (turnId) event.turnId = turnId;
    if (toolCallId) event.toolCallId = toolCallId;
    return event;
  }
}

/**
 * Polymorphic registry for lightweight hook beat handlers.
 */
export class HookBeatRegistry {
  private readonly handlers = new Map<string, () => HookBeatHandler>();

  constructor(handlers: Iterable<HookBeatHandler> = []) {
    for (const handler of handlers) {
      this.register(handler);
    }
  }

  register(handler: HookBeatHandler): this {
    return this.registerFactory(handler.provider, () => handler);
  }

  registerFactory(provider: HookProvider, create: () => HookBeatHandler): this {
    if (this.handlers.has(provider)) {
      throw new RuntimeError(`Hook beat handler is already registered: ${provider}.`);
    }
    let handler: HookBeatHandler | undefined;
    this.handlers.set(provider, () => handler ??= create());
    return this;
  }

  has(provider: string): provider is HookProvider {
    return this.handlers.has(provider);
  }

  find(provider: string): HookBeatHandler | undefined {
    return this.handlers.get(provider)?.();
  }

  get(provider: HookProvider): HookBeatHandler {
    const handler = this.find(provider);
    if (!handler) throw new RuntimeError(`Unsupported hook provider: ${provider}.`);
    return handler;
  }
}

export function createDefaultHookBeatRegistry(): HookBeatRegistry {
  return new HookBeatRegistry()
    .registerFactory('codex', () => new CodexBeatHandler())
    .registerFactory('claude', () => new ClaudeBeatHandler())
    .registerFactory('antigravity', () => new AntigravityBeatHandler())
    .registerFactory('cursor', () => new CursorBeatHandler())
    .registerFactory('kimi', () => new KimiBeatHandler());
}

export const defaultHookBeatRegistry = createDefaultHookBeatRegistry();

function sequence(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
}
