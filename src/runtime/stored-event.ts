import { AgentEvent, eventIdentifier, isProvider, relayJobIdentifier } from '../shared/events';
import { object } from './files';
import { validProjectLabel } from './project-label';

export const activityRetentionMs = 7 * 24 * 60 * 60 * 1000;
const storedKinds: ReadonlySet<unknown> = new Set<AgentEvent['kind']>([
  'session.started', 'session.ended', 'agent.active', 'agent.finished', 'agent.needsInput',
  'agent.failed', 'agent.interrupted', 'agent.idle', 'tool.failed',
]);

export function parseStoredEvent(raw: unknown): AgentEvent | undefined {
  const value = object(raw);
  const sessionId = eventIdentifier(value?.sessionId);
  const sourceEvent = eventIdentifier(value?.sourceEvent);
  if (!value || !isProvider(value.provider) || !storedKinds.has(value.kind) || !sessionId || !sourceEvent ||
      typeof value.occurredAt !== 'string' || !Number.isFinite(Date.parse(value.occurredAt))) return;
  const turnId = eventIdentifier(value.turnId);
  const toolCallId = eventIdentifier(value.toolCallId);
  const parentSessionId = eventIdentifier(value.parentSessionId);
  const event: AgentEvent = {
    provider: value.provider, kind: value.kind as AgentEvent['kind'], sourceEvent, sessionId, occurredAt: value.occurredAt,
    ...(turnId && { turnId }), ...(toolCallId && { toolCallId }), ...(parentSessionId && { parentSessionId }),
  };
  const dedupeId = eventIdentifier(value.dedupeId);
  if (dedupeId) event.dedupeId = dedupeId;
  if (typeof value.startsTurn === 'boolean') event.startsTurn = value.startsTurn;
  else if (event.provider === 'antigravity' && event.sourceEvent === 'PreInvocation' && event.toolCallId) {
    // Older runtimes encoded the provider's invocation number in this ID.
    const invocation = /^invocation:\d+:(\d+)$/.exec(event.toolCallId)?.[1];
    if (invocation !== undefined) event.startsTurn = Number(invocation) === 0;
  }
  const relayJobId = relayJobIdentifier(value.relayJobId);
  if (relayJobId) event.relayJobId = relayJobId;
  if (validProjectLabel(value.projectLabel)) event.projectLabel = value.projectLabel;
  if (event.provider === 'cursor' && typeof value.accountLabel === 'string' && /^[a-z\d]…@…$/.test(value.accountLabel)) {
    event.accountLabel = value.accountLabel;
  }
  return event;
}
