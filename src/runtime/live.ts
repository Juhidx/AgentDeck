import { LiveSession, sessionRows } from '../shared/sessions';
import { recentEvents } from './event-store';
import { agentDeckHome } from './paths';
import { readStoredSessions } from './session-store';
import { FleetJobReader } from './sources/fleet';

export async function readSessions(home = agentDeckHome(), fleetRows?: readonly LiveSession[]): Promise<LiveSession[]> {
  const [stored, recent, fleet] = await Promise.all([
    readStoredSessions(home), recentEvents(home, 300), fleetRows ?? new FleetJobReader().read(),
  ]);
  const projected = new Set(stored.map(event => `${event.provider}:${event.sessionId}`));
  const native = sessionRows([...stored, ...recent.filter(event => !projected.has(`${event.provider}:${event.sessionId}`))]);
  return [...native, ...fleet].sort((a, b) => b.last.occurredAt.localeCompare(a.last.occurredAt));
}
