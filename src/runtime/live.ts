import { compareLiveSessions, LiveSession, sessionRows } from '../shared/sessions';
import { publishActivityChange, SessionEventFallback } from './event-store';
import { agentDeckHome, antigravityTranscriptHomes } from './paths';
import { clearSessionDismissal, readStoredSessions, storeSessionDismissal } from './session-store';
import { AntigravitySubagentReader } from './sources/antigravity-transcripts';
import { CodexSubagentReader } from './sources/codex-source';
import { FleetJobReader } from './sources/fleet';

const staleActiveMs = 30 * 60 * 1000;
const fileSessionStore = { readStoredSessions, clearSessionDismissal, storeSessionDismissal, publishActivityChange };

export class LiveSessionService {
  private activeCodexIds = new Set<string>();

  constructor(
    private readonly home = agentDeckHome(),
    private readonly supplemental: LiveSessionSource = new SupplementalSessionReader(),
    private readonly eventFallback: Pick<SessionEventFallback, 'read'> = new SessionEventFallback(home),
    private readonly store: typeof fileSessionStore = fileSessionStore,
    private readonly clock = Date.now,
  ) {}

  readSupplemental(activeCodexIds: ReadonlySet<string> = this.activeCodexIds): Promise<readonly LiveSession[]> {
    return this.supplemental.read(activeCodexIds);
  }

  async read(supplementalRows?: readonly LiveSession[]): Promise<LiveSession[]> {
    const stored = await this.store.readStoredSessions(this.home);
    const projected = new Set(stored.events.map(sessionKey));
    const native = sessionRows([...stored.events, ...await this.eventFallback.read(projected)]);
    const activeCodexIds = new Set(native
      .filter(row => row.provider === 'codex' && (row.status === 'active' || row.status === 'waiting'))
      .map(row => row.sessionId));
    this.activeCodexIds = activeCodexIds;
    const supplemental = supplementalRows ?? await this.readSupplemental(activeCodexIds);
    const rows = mergeSessionRows(native, supplemental);
    const hidden = new Set<string>();
    const clearing: Promise<void>[] = [];
    for (const [key, row] of rows) {
      for (const identity of dismissalIdentities(row)) {
        const dismissal = stored.dismissalFor(identity);
        if (!dismissal) continue;
        // Tools, late completion callbacks, and heartbeat updates cannot revive a row.
        if (!row.turnStartedAt || row.turnStartedAt <= dismissal.through) hidden.add(key);
        else clearing.push(this.store.clearSessionDismissal(identity, dismissal, this.home).catch(() => undefined));
      }
    }
    await Promise.all(clearing);
    return visibleSessionRows(rows, hidden, this.clock());
  }

  async dismiss(row: LiveSession): Promise<void> {
    await Promise.all(dismissalIdentities(row).map(identity => this.store.storeSessionDismissal({ ...row, ...identity }, this.home)));
    await this.store.publishActivityChange(this.home);
  }
}

export function readSessions(home = agentDeckHome(), supplementalRows?: readonly LiveSession[],
  eventFallback?: SessionEventFallback, clock = Date.now): Promise<LiveSession[]> {
  return new LiveSessionService(home, undefined, eventFallback, undefined, clock).read(supplementalRows);
}

export function dismissSession(row: LiveSession, home: string): Promise<void> {
  return new LiveSessionService(home).dismiss(row);
}

function mergeSessionRows(native: readonly LiveSession[], supplemental: readonly LiveSession[]): Map<string, LiveSession> {
  const rows = new Map(supplemental.map(row => [sessionKey(row), row]));
  for (const hook of native) {
    const key = sessionKey(hook);
    const log = rows.get(key);
    if (!log) {
      rows.set(key, hook);
      continue;
    }
    const row = log.last.occurredAt > hook.last.occurredAt ? { ...log } : { ...hook };
    const latestTurn = [log.turnStartedAt, hook.turnStartedAt].filter(time => time !== undefined).sort().at(-1);
    if (latestTurn) row.turnStartedAt = latestTurn;
    if (row.last === log.last) {
      row.previous = hook.last;
      row.trail = [hook.last, ...(hook.trail ?? [])].slice(0, 5);
    }
    const parent = hook.parentSessionId ?? log.parentSessionId;
    if (parent) row.parentSessionId = parent;
    const projectLabel = hook.projectLabel ?? log.projectLabel;
    if (projectLabel) row.projectLabel = projectLabel;
    if (hook.accountLabel) row.accountLabel = hook.accountLabel;
    if (hook.relayJobId) row.relayJobId = hook.relayJobId;
    if (hook.isSubagent || log.isSubagent) row.isSubagent = true;
    const origin = log.origin ?? hook.origin;
    if (origin) row.origin = origin;
    rows.set(key, row);
  }
  reconcileRelayJobs(rows);
  return rows;
}

function visibleSessionRows(rows: ReadonlyMap<string, LiveSession>, hidden: ReadonlySet<string>, now: number): LiveSession[] {
  const visible = [...rows].flatMap(([key, rawRow]) => {
    if (hidden.has(key)) return [];
    const row = expireStaleActive(rawRow, now);
    if (!row.parentSessionId || (row.status !== 'active' && row.status !== 'waiting')) return [row];
    const parentKey = sessionKey({ provider: row.parentProvider ?? row.provider, sessionId: row.parentSessionId });
    const parent = rows.get(parentKey);
    const finishedParent = parent && (parent.status === 'ended' ||
      ((row.relayJobId || parent.relayJobId) && terminalJob(parent)));
    return hidden.has(parentKey) || finishedParent
      ? [{ ...row, detachedFromParent: true as const }]
      : [row];
  });
  return visible.sort(compareLiveSessions);
}

function expireStaleActive(row: LiveSession, now: number): LiveSession {
  if (row.status !== 'active') return row;
  const lastAt = Date.parse(row.last.occurredAt);
  const heartbeatAt = row.heartbeatAt ? Date.parse(row.heartbeatAt) : Number.NaN;
  const latest = Number.isFinite(heartbeatAt) ? Math.max(lastAt, heartbeatAt) : lastAt;
  if (!Number.isFinite(latest) || now - latest <= staleActiveMs) return row;
  return { ...row, status: 'ended' };
}

function reconcileRelayJobs(rows: Map<string, LiveSession>): void {
  const jobs = new Map<string, LiveSession>();
  const claims = new Map<string, LiveSession[]>();
  for (const [key, row] of rows) {
    const { relayJobId, ...session } = row;
    if (!relayJobId) continue;
    if (row.source === 'fleet' || row.source === 'shell') {
      jobs.set(relayJobId, row);
      continue;
    }
    // A worker's native subagents can inherit the same environment variable.
    // Only an unambiguous non-subagent claim can replace a Fleet row.
    if (!row.parentSessionId && !row.isSubagent) {
      const candidates = claims.get(relayJobId) ?? [];
      candidates.push(session);
      claims.set(relayJobId, candidates);
    }
    rows.set(key, session);
  }
  for (const [id, job] of jobs) {
    const [worker, duplicate] = claims.get(id)?.filter(row => row.provider === job.provider) ?? [];
    if (!worker || duplicate) continue;
    const status = job.status === 'active' && worker.status === 'waiting' ? 'waiting' : job.status;
    const row: LiveSession = { ...job, ...worker, origin: 'relay', startedAt: job.startedAt, status, turnStartedAt: job.startedAt };
    // Fleet owns the process lifecycle. Keep the provider's latest action
    // while it runs, and show the job outcome after the process exits.
    if (terminalJob(job)) {
      row.last = job.last;
      row.trail = [worker.last, ...(worker.trail ?? [])].slice(0, 5);
      row.previous = worker.last;
    }
    if (!worker.source) delete row.source;
    rows.delete(sessionKey(job));
    rows.set(sessionKey(worker), row);
    jobs.set(id, row);
  }
  for (const [id, row] of jobs) {
    const parent = row.parentJobId && jobs.get(row.parentJobId);
    if (parent && parent.provider !== 'shell' && parent.relayJobId !== id) {
      rows.set(sessionKey(row), { ...row, parentProvider: parent.provider, parentSessionId: parent.sessionId });
    }
  }
}

function terminalJob(row: LiveSession): boolean {
  return row.status === 'finished' || row.status === 'failed' || row.status === 'interrupted' || row.status === 'ended';
}

function dismissalIdentities(row: LiveSession): Pick<LiveSession, 'provider' | 'sessionId'>[] {
  const fleetId = row.relayJobId && `fleet:${row.relayJobId}`;
  // Either projection can outlive the other when hook or Fleet data expires.
  return fleetId && fleetId !== row.sessionId ? [row, { provider: row.provider, sessionId: fleetId }] : [row];
}

export interface LiveSessionSource {
  read(activeCodexIds?: ReadonlySet<string>): Promise<readonly LiveSession[]>;
}

export class SupplementalSessionReader implements LiveSessionSource {
  constructor(private readonly sources: readonly LiveSessionSource[] = supplementalSessionSources()) {}

  async read(activeCodexIds?: ReadonlySet<string>): Promise<LiveSession[]> {
    return (await Promise.all(this.sources.map(source => source.read(activeCodexIds)))).flat();
  }
}

export function supplementalSessionSources(antigravityRoots = antigravityTranscriptHomes,
  fleet = new FleetJobReader()): readonly LiveSessionSource[] {
  // Later sources take precedence for the same session identity.
  return [fleet, new CodexSubagentReader(), new AntigravitySubagentReader(antigravityRoots)];
}

function sessionKey(row: Pick<LiveSession, 'provider' | 'sessionId'>): string {
  return `${row.provider}:${row.sessionId}`;
}
