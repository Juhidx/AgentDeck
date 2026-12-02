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
    if (hook.isSubagent || log.isSubagent) row.isSubagent = true;
    rows.set(key, row);
  }
  const visible: LiveSession[] = [];
  const clearing: Promise<void>[] = [];
  for (const row of rows.values()) {
    const dismissal = stored.dismissalFor(row);
    if (dismissal) {
      // Tools, late completion callbacks, and heartbeat updates cannot revive a row.
      if (!row.turnStartedAt || row.turnStartedAt <= dismissal.through) continue;
      clearing.push(clearSessionDismissal(row, dismissal, home).catch(() => undefined));
    }
    visible.push(row);
  }
  await Promise.all(clearing);
  return visible.sort((a, b) => b.last.occurredAt.localeCompare(a.last.occurredAt));
}

export async function dismissSession(row: LiveSession, home: string): Promise<void> {
  await storeSessionDismissal(row, home);
  await publishActivityChange(home);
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
