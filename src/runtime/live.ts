import { LiveSession, sessionRows } from '../shared/sessions';
import { publishActivityChange, recentEvents } from './event-store';
import { agentDeckHome } from './paths';
import { clearSessionDismissal, readStoredSessions, storeSessionDismissal } from './session-store';
import { AntigravitySubagentReader } from './sources/antigravity-source';
import { CodexSubagentReader } from './sources/codex-source';
import { FleetJobReader } from './sources/fleet';

export async function readSessions(home = agentDeckHome(), supplementalRows?: readonly LiveSession[]): Promise<LiveSession[]> {
  const [stored, recent, supplemental] = await Promise.all([
    readStoredSessions(home), recentEvents(home, 300), supplementalRows ?? new SupplementalSessionReader().read(),
  ]);
  const projected = new Set(stored.events.map(sessionKey));
  const native = sessionRows([...stored.events, ...recent.filter(event => !projected.has(sessionKey(event)))]);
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
  const hidden = new Set<string>();
  const clearing: Promise<void>[] = [];
  for (const [key, row] of rows) {
    for (const identity of dismissalIdentities(row)) {
      const dismissal = stored.dismissalFor(identity);
      if (!dismissal) continue;
      // Tools, late completion callbacks, and heartbeat updates cannot revive a row.
      if (!row.turnStartedAt || row.turnStartedAt <= dismissal.through) hidden.add(key);
      else clearing.push(clearSessionDismissal(identity, dismissal, home).catch(() => undefined));
    }
  }
  await Promise.all(clearing);
  const visible = [...rows].flatMap(([key, row]) => {
    if (hidden.has(key)) return [];
    if (!row.parentSessionId || (row.status !== 'active' && row.status !== 'waiting')) return [row];
    const parentKey = sessionKey({ provider: row.parentProvider ?? row.provider, sessionId: row.parentSessionId });
    const parent = rows.get(parentKey);
    return hidden.has(parentKey) || parent?.status === 'ended' || (parent?.relayJobId && terminalJob(parent))
      ? [{ ...row, detachedFromParent: true as const }]
      : [row];
  });
  return visible.sort((a, b) => b.last.occurredAt.localeCompare(a.last.occurredAt));
}

export async function dismissSession(row: LiveSession, home: string): Promise<void> {
  await Promise.all(dismissalIdentities(row).map(identity => storeSessionDismissal({ ...row, ...identity }, home)));
  await publishActivityChange(home);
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

export class SupplementalSessionReader {
  constructor(
    private readonly antigravity = new AntigravitySubagentReader(),
    private readonly codex = new CodexSubagentReader(),
    private readonly fleet = new FleetJobReader(),
  ) {}

  async read(): Promise<LiveSession[]> {
    const [antigravity, rollouts, fleet] = await Promise.all([this.antigravity.read(), this.codex.read(), this.fleet.read()]);
    // Prefer a provider's transcript to a previously published Fleet projection.
    return [...fleet, ...rollouts, ...antigravity];
  }
}

function sessionKey(row: Pick<LiveSession, 'provider' | 'sessionId'>): string {
  return `${row.provider}:${row.sessionId}`;
}
