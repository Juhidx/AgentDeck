export type Provider = 'antigravity' | 'claude' | 'codex' | 'copilot' | 'cursor' | 'kimi';

export interface AgentEvent {
  provider: Provider;
  kind: 'session.started' | 'session.ended' | 'agent.active' | 'agent.finished' | 'agent.needsInput' |
    'agent.failed' | 'agent.interrupted' | 'agent.idle' | 'tool.failed';
  occurredAt: string;
  sessionId: string;
  sourceEvent: string;
  turnId?: string;
  dedupeId?: string;
  toolCallId?: string;
  parentSessionId?: string;
  projectLabel?: string;
}

export function eventIdentifier(value: unknown): string | undefined {
  if (typeof value === 'string' && /^[a-z\d_.:-]{1,200}$/i.test(value)) return value;
}

export function isPromptEvent(event: Pick<AgentEvent, 'sourceEvent'>): boolean {
  return event.sourceEvent === 'UserPromptSubmit' || event.sourceEvent === 'beforeSubmitPrompt' ||
    event.sourceEvent === 'TurnStarted' || event.sourceEvent === 'PreInvocation';
}

export function subagentLifecycleEvent(event: Pick<AgentEvent, 'sourceEvent'>): 'subagentstart' | 'subagentstop' | undefined {
  const name = event.sourceEvent.toLowerCase();
  if (name === 'subagentstart' || name === 'subagentstop') return name;
}
