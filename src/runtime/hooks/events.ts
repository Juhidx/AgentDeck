import { AgentEvent } from '../../shared/events';
import { object } from '../files';

export type HookProvider = 'codex' | 'claude';

export function isHookProvider(input: unknown): input is HookProvider {
  return input === 'codex' || input === 'claude';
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

export const eventKinds: Record<HookProvider, Readonly<Record<string, AgentEvent['kind']>>> = {
  codex: { ...common, Interrupt: 'agent.interrupted' },
  claude: { ...common, Notification: 'agent.needsInput', StopFailure: 'agent.failed', PostToolUseFailure: 'tool.failed' },
};

export function normalizeHook(provider: HookProvider, name: string, input: unknown): AgentEvent | undefined {
  const payload = object(input);
  const kind = Object.hasOwn(eventKinds[provider], name) ? eventKinds[provider][name] : undefined;
  if (!kind || payload?.hook_event_name !== name) return;

  const sessionId = identifier(payload.session_id);
  if (!sessionId) return;

  const event: AgentEvent = { provider, kind, sourceEvent: name, occurredAt: new Date().toISOString(), sessionId };
  if (name === 'Notification') {
    if (payload.notification_type === 'idle_prompt') event.kind = 'agent.idle';
    else if (payload.notification_type !== 'permission_prompt') return;
  }

  const turnId = identifier(payload.turn_id);
  if (turnId) event.turnId = turnId;
  const toolCallId = identifier(payload.tool_use_id) ?? identifier(payload.call_id);
  if (toolCallId) event.toolCallId = toolCallId;
  if (name === 'SubagentStart' || name === 'SubagentStop') {
    const agentId = identifier(payload.agent_id);
    if (!agentId || sessionId === agentId) return;
    event.sessionId = agentId;
    event.parentSessionId = sessionId;
  }
  return event;
}

function identifier(value: unknown): string | undefined {
  if (typeof value === 'string' && /^[a-z\d_.:-]{1,200}$/i.test(value)) return value;
}
