import { AgentEvent, eventIdentifier } from '../../shared/events';
import { hash, object } from '../files';

export const cursorEvents = [
  'sessionStart', 'sessionEnd', 'beforeSubmitPrompt', 'postToolUse', 'postToolUseFailure',
  'subagentStart', 'subagentStop', 'stop',
];

export function cursorHookOutput(event: string): string | undefined {
  // Leave beforeSubmitPrompt output empty so Cursor can retain another handler's decision.
  if (event === 'subagentStart') return '{"permission":"allow"}';
  if (event === 'stop' || event === 'subagentStop') return '{}';
}

export function normalizeCursorHook(name: string, input: unknown): AgentEvent | undefined {
  const payload = object(input);
  if (payload?.hook_event_name !== name) return;

  const subagent = name === 'subagentStart' || name === 'subagentStop';
  const conversation = eventIdentifier(payload.conversation_id) ?? eventIdentifier(payload.session_id);
  const parent = subagent ? (eventIdentifier(payload.parent_conversation_id) ?? conversation) : undefined;
  const sessionId = subagent ? subagentIdentity(payload, parent) : conversation;
  const kind = cursorEventKind(name, payload);
  if (!sessionId || !kind || (subagent && (!parent || parent === sessionId))) return;

  const event: AgentEvent = { provider: 'cursor', kind, sourceEvent: name, occurredAt: new Date().toISOString(), sessionId };
  if (parent) event.parentSessionId = parent;
  const generation = eventIdentifier(payload.generation_id);
  const toolCallId = eventIdentifier(payload.tool_use_id) ?? eventIdentifier(payload.tool_call_id);
  if (generation) event.turnId = generation;
  if (toolCallId) event.toolCallId = toolCallId;
  return event;
}

function subagentIdentity(payload: Record<string, unknown>, parent: string | undefined): string | undefined {
  const explicit = eventIdentifier(payload.subagent_id);
  if (explicit) return explicit;
  const path = payload.agent_transcript_path;
  // Some Cursor stop payloads identify a subagent only through its transcript path. Persist an opaque ID.
  if (parent && typeof path === 'string' && path.length > 0 && path.length <= 4096) {
    return `subagent:${hash(JSON.stringify([parent, path.replaceAll('\\', '/')]))}`;
  }
}

function cursorEventKind(name: string, payload: Record<string, unknown>): AgentEvent['kind'] | undefined {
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
