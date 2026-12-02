import { AgentEvent, eventIdentifier, relayJobIdentifier } from '../shared/events';
import { object } from './files';
import { validProjectLabel } from './project-label';

export const activityRetentionMs = 7 * 24 * 60 * 60 * 1000;

export function parseStoredEvent(raw: unknown): AgentEvent | undefined {
  const value = object(raw);
  if (!value || typeof value.provider !== 'string' || typeof value.kind !== 'string' ||
      typeof value.sourceEvent !== 'string' || typeof value.sessionId !== 'string' ||
      typeof value.occurredAt !== 'string' || !Number.isFinite(Date.parse(value.occurredAt))) return;
  const event: AgentEvent = {
    provider: value.provider as AgentEvent['provider'], kind: value.kind as AgentEvent['kind'],
    sourceEvent: value.sourceEvent, sessionId: value.sessionId, occurredAt: value.occurredAt,
  };
  if (typeof value.turnId === 'string') event.turnId = value.turnId;
  const dedupeId = eventIdentifier(value.dedupeId);
  if (dedupeId) event.dedupeId = dedupeId;
  if (typeof value.toolCallId === 'string') event.toolCallId = value.toolCallId;
  if (typeof value.startsTurn === 'boolean') event.startsTurn = value.startsTurn;
  else if (event.provider === 'antigravity' && event.sourceEvent === 'PreInvocation' && event.toolCallId) {
    // Older runtimes encoded the provider's invocation number in this ID.
    const invocation = /^invocation:\d+:(\d+)$/.exec(event.toolCallId)?.[1];
    if (invocation !== undefined) event.startsTurn = Number(invocation) === 0;
  }
  if (typeof value.parentSessionId === 'string') event.parentSessionId = value.parentSessionId;
  const relayJobId = relayJobIdentifier(value.relayJobId);
  if (relayJobId) event.relayJobId = relayJobId;
  if (validProjectLabel(value.projectLabel)) event.projectLabel = value.projectLabel;
  if (event.provider === 'cursor' && typeof value.accountLabel === 'string' && /^[a-z\d]…@…$/.test(value.accountLabel)) {
    event.accountLabel = value.accountLabel;
  }
  return event;
}
