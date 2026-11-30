import { LiveSession, sessionRows } from '../shared/sessions';
import { recentEvents } from './event-store';
import { agentDeckHome } from './paths';

export async function readSessions(home = agentDeckHome()): Promise<LiveSession[]> {
  return sessionRows(await recentEvents(home, 300));
}
