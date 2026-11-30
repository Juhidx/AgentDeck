import { AgentEvent, eventIdentifier } from '../../shared/events';
import { object } from '../files';
import { normalizeCursorHook } from './cursor';
import { normalizeKimiHook } from './kimi';

export type GroupedHookProvider = 'codex' | 'claude';
export type HookProvider = GroupedHookProvider | 'cursor' | 'kimi';

export function isHookProvider(input: unknown): input is HookProvider {
  return input === 'codex' || input === 'claude' || input === 'cursor' || input === 'kimi';
}

const common = {
  SessionStart: 'session.started',
  SessionEnd: 'session.ended',
  UserPromptSubmit: 'agent.active',
  PostToolUse: 'agent.active',
  PermissionRequest: 'agent.needsInput',
  SubagentStart: 'session.started',
  SubagentStop: 'agent.finished',
  Stop: 'agent.finished',
} satisfies Record<string, AgentEvent['kind']>;

export const eventKinds: Record<GroupedHookProvider, Readonly<Record<string, AgentEvent['kind']>>> = {
  codex: { ...common, Interrupt: 'agent.interrupted' },
  claude: { ...common, Notification: 'agent.needsInput', StopFailure: 'agent.failed', PostToolUseFailure: 'tool.failed' },
};

export function normalizeHook(provider: HookProvider, name: string, input: unknown): AgentEvent | undefined {
  if (provider === 'cursor') return normalizeCursorHook(name, input);
  if (provider === 'kimi') return normalizeKimiHook(name, input);
  const payload = object(input);
  const kind = Object.hasOwn(eventKinds[provider], name) ? eventKinds[provider][name] : undefined;
  if (!kind || payload?.hook_event_name !== name) return;

  const sessionId = eventIdentifier(payload.session_id);
  if (!sessionId) return;

  const event: AgentEvent = { provider, kind, sourceEvent: name, occurredAt: new Date().toISOString(), sessionId };
  if (name === 'Notification') {
    if (payload.notification_type === 'idle_prompt') event.kind = 'agent.idle';
    else if (payload.notification_type !== 'permission_prompt') return;
  }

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
