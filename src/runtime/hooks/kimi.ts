import { AgentEvent, eventIdentifier } from '../../shared/events';
import { object } from '../files';

const kimiEventKinds: Readonly<Record<string, AgentEvent['kind']>> = {
  SessionStart: 'session.started', SessionEnd: 'session.ended',
  UserPromptSubmit: 'agent.active', TurnStarted: 'agent.active', PostToolUse: 'agent.active',
  PostToolUseFailure: 'tool.failed', PermissionRequest: 'agent.needsInput', PermissionResult: 'agent.active',
  Stop: 'agent.finished', StopFailure: 'agent.failed', Interrupt: 'agent.interrupted',
  SubagentStart: 'session.started', SubagentStop: 'agent.finished',
};

export const kimiEvents = Object.keys(kimiEventKinds);

export function normalizeKimiHook(name: string, input: unknown): AgentEvent | undefined {
  const payload = object(input);
  const kind = Object.hasOwn(kimiEventKinds, name) ? kimiEventKinds[name] : undefined;
  if (!kind || payload?.hook_event_name !== name) return;

  const conversation = eventIdentifier(payload.session_id);
  const subagent = name === 'SubagentStart' || name === 'SubagentStop';
  const parent = subagent ? (eventIdentifier(payload.parent_session_id) ?? conversation) : undefined;
  const sessionId = subagent ? (eventIdentifier(payload.subagent_id) ?? eventIdentifier(payload.agent_id)) : conversation;
  if (!sessionId || (subagent && (!parent || parent === sessionId))) return;

  const event: AgentEvent = { provider: 'kimi', kind, sourceEvent: name, occurredAt: new Date().toISOString(), sessionId };
  if (parent) event.parentSessionId = parent;
  const turnId = eventIdentifier(payload.turn_id);
  const toolCallId = eventIdentifier(payload.tool_call_id) ?? eventIdentifier(payload.tool_use_id) ?? eventIdentifier(payload.request_id);
  if (turnId) event.turnId = turnId;
  if (toolCallId) event.toolCallId = toolCallId;
  return event;
}
