export type Provider = 'antigravity' | 'claude' | 'codex' | 'copilot' | 'cursor' | 'kimi';

export interface AgentEvent {
  provider: Provider;
  kind: 'session.started' | 'session.ended' | 'agent.active' | 'agent.finished' | 'agent.needsInput' |
    'agent.failed' | 'agent.interrupted' | 'agent.idle' | 'tool.failed';
  occurredAt: string;
  sessionId: string;
  sourceEvent: string;
  turnId?: string;
  toolCallId?: string;
  parentSessionId?: string;
}
