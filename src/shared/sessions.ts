import { AgentEvent, Provider, isPromptEvent } from './events';
import { LiveProvider } from './providers';

export type SessionStatus = 'ready' | 'active' | 'waiting' | 'finished' | 'failed' | 'interrupted' | 'ended';
export type LiveWorkerOrigin = 'subagent' | 'relay' | 'swarm';

export interface LiveSession {
  provider: LiveProvider;
  sessionId: string;
  parentSessionId?: string;
  parentProvider?: Provider;
  parentJobId?: string;
  relayJobId?: string;
  detachedFromParent?: true;
  isSubagent?: true;
  origin?: LiveWorkerOrigin;
  displayTitle?: string;
  projectLabel?: string;
  accountLabel?: string;
  contextPercent?: number;
  contextUsedTokens?: number;
  contextWindowTokens?: number;
  source?: 'hook' | 'rollout' | 'agyfeed' | 'fleet' | 'shell';
  progress?: { step: number; total?: number };
  heartbeatAt?: string;
  status: SessionStatus;
  startedAt: string;
  turnStartedAt?: string;
  last: Pick<AgentEvent, 'kind' | 'sourceEvent' | 'occurredAt'>;
  previous?: LiveSession['last'];
  trail?: LiveSession['last'][];
}

export function isActiveSessionStatus(status: SessionStatus): boolean {
  return status === 'active' || status === 'waiting';
}

export function compareLiveSessions(left: LiveSession, right: LiveSession): number {
  const activeDelta = Number(isActiveSessionStatus(right.status)) - Number(isActiveSessionStatus(left.status));
  if (activeDelta !== 0) return activeDelta;
  return right.last.occurredAt.localeCompare(left.last.occurredAt);
}

export function dismissibleAt(row: LiveSession): number {
  const last = Date.parse(row.last.occurredAt);
  if (row.status !== 'active' && row.status !== 'waiting') return last;
  return Math.max(last, row.heartbeatAt ? Date.parse(row.heartbeatAt) : last) + 24 * 60 * 60 * 1000;
}

interface Timeline {
  row: LiveSession;
  currentTurn?: string;
  closedTurns: Set<string>;
  seenTurns: Set<string>;
}

export function sessionRows(events: AgentEvent[]): LiveSession[] {
  const sessions = new Map<string, Timeline>();
  for (const event of [...events].sort((left, right) => left.occurredAt.localeCompare(right.occurredAt))) {
    const key = `${event.provider}:${event.sessionId}`;
    const timeline = sessions.get(key);
    const { kind, sourceEvent, occurredAt } = event;
    if (timeline && shouldIgnore(timeline, event)) continue;

    const nextStatus = statusFor(event, timeline?.row.status);
    const prompt = isPromptEvent(event);
    const newTurn = kind === 'session.started' || (prompt &&
      (event.turnId ? event.turnId !== timeline?.currentTurn :
        event.startsTurn === true || sourceEvent !== 'PreInvocation' || !timeline ||
        timeline.row.status === 'ready' || terminal(timeline.row.status)));
    const turnStartedAt = newTurn ? occurredAt : timeline?.row.turnStartedAt;
    const row: LiveSession = {
      provider: event.provider, sessionId: event.sessionId, status: nextStatus,
      startedAt: kind === 'session.started' ? occurredAt : timeline?.row.startedAt ?? occurredAt,
      last: { kind, sourceEvent, occurredAt },
    };
    if (turnStartedAt) row.turnStartedAt = turnStartedAt;
    const projectLabel = event.projectLabel ?? timeline?.row.projectLabel;
    if (projectLabel) row.projectLabel = projectLabel;
    const accountLabel = event.accountLabel ?? timeline?.row.accountLabel;
    if (accountLabel) row.accountLabel = accountLabel;
    const parent = event.parentSessionId ?? timeline?.row.parentSessionId;
    if (parent) {
      row.parentSessionId = parent;
      row.origin = 'subagent';
    }
    const relayJobId = event.relayJobId ?? timeline?.row.relayJobId;
    if (relayJobId) row.relayJobId = relayJobId;
    if (timeline) {
      row.previous = timeline.row.last;
      row.trail = [timeline.row.last, ...(timeline.row.trail ?? [])].slice(0, 5);
    }

    const reopen = kind === 'session.started' && timeline?.row.status === 'ended';
    const closedTurns = reopen ? new Set<string>() : timeline?.closedTurns ?? new Set<string>();
    const seenTurns = reopen ? new Set<string>() : timeline?.seenTurns ?? new Set<string>();
    const currentTurn = event.turnId ?? (reopen || prompt ? undefined : timeline?.currentTurn);
    if (currentTurn) seenTurns.add(currentTurn);
    if (currentTurn && terminal(nextStatus)) closedTurns.add(currentTurn);
    sessions.set(key, currentTurn ? { row, closedTurns, seenTurns, currentTurn } : { row, closedTurns, seenTurns });
  }
  return [...sessions.values()].map(({ row }) => row).sort(compareLiveSessions);
}

function shouldIgnore(timeline: Timeline, event: AgentEvent): boolean {
  if (event.kind === 'session.started') return timeline.row.status !== 'ready' && timeline.row.status !== 'ended';
  if (timeline.row.status === 'ended') return true;
  if (event.kind === 'session.ended') return false;
  if (event.turnId && event.turnId !== timeline.currentTurn && timeline.seenTurns.has(event.turnId)) return true;
  if (event.kind !== 'agent.active' && event.kind !== 'agent.needsInput' && event.kind !== 'agent.idle' && event.kind !== 'tool.failed') return false;
  if (event.turnId) return timeline.closedTurns.has(event.turnId);
  return terminal(timeline.row.status) && !isPromptEvent(event);
}

function terminal(status: SessionStatus): boolean {
  return status === 'finished' || status === 'failed' || status === 'interrupted' || status === 'ended';
}

function statusFor(event: AgentEvent, current: SessionStatus | undefined): SessionStatus {
  switch (event.kind) {
    case 'session.started': return event.parentSessionId ? 'active' : 'ready';
    case 'session.ended': return 'ended';
    case 'agent.finished': return 'finished';
    case 'agent.active': return 'active';
    case 'agent.needsInput': return 'waiting';
    case 'agent.idle': return current === 'waiting' ? 'waiting' : 'ready';
    case 'agent.failed': return 'failed';
    case 'agent.interrupted': return 'interrupted';
    case 'tool.failed': return current ?? 'active';
  }
}
