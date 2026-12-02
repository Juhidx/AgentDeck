import { LiveSession, sessionRows } from '../shared/sessions';
import { recentEvents } from './event-store';
import { agentDeckHome } from './paths';
import { readStoredSessions } from './session-store';
import { CodexSubagentReader } from './sources/codex-source';
import { FleetJobReader } from './sources/fleet';

export async function readSessions(home = agentDeckHome(), supplementalRows?: readonly LiveSession[]): Promise<LiveSession[]> {
  const [stored, recent, supplemental] = await Promise.all([
    readStoredSessions(home), recentEvents(home, 300), supplementalRows ?? readSupplementalSessions(),
  ]);
  const projected = new Set(stored.map(event => `${event.provider}:${event.sessionId}`));
  const native = sessionRows([...stored, ...recent.filter(event => !projected.has(`${event.provider}:${event.sessionId}`))]);
  const rows = new Map(supplemental.map(row => [sessionKey(row), row]));
  for (const hook of native) {
    const key = sessionKey(hook);
    const log = rows.get(key);
    if (!log) {
      rows.set(key, hook);
      continue;
    }
    const row = log.last.occurredAt > hook.last.occurredAt ? { ...log } : { ...hook };
    const parent = hook.parentSessionId ?? log.parentSessionId;
    if (parent) row.parentSessionId = parent;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.last.occurredAt.localeCompare(a.last.occurredAt));
}

export async function readSupplementalSessions(): Promise<LiveSession[]> {
  const [rollouts, fleet] = await Promise.all([new CodexSubagentReader().read(), new FleetJobReader().read()]);
  return [...rollouts, ...fleet];
}

function sessionKey(row: LiveSession): string {
  return `${row.provider}:${row.sessionId}`;
}
