import { LiveSession, sessionRows } from '../shared/sessions';
import { recentEvents } from './event-store';
import { agentDeckHome } from './paths';
import { readStoredSessions } from './session-store';

export async function readSessions(home = agentDeckHome()): Promise<LiveSession[]> {
  const [stored, recent] = await Promise.all([readStoredSessions(home), recentEvents(home, 300)]);
  const projected = new Set(stored.map(event => `${event.provider}:${event.sessionId}`));
  return sessionRows([...stored, ...recent.filter(event => !projected.has(`${event.provider}:${event.sessionId}`))]);
}
