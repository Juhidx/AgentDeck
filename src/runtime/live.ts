import { LiveSession, sessionRows } from '../shared/sessions';
import { recentEvents } from './event-store';
import { agentDeckHome } from './paths';
import { readStoredSessions } from './session-store';
import { AntigravitySubagentReader } from './sources/antigravity-source';
import { CodexSubagentReader } from './sources/codex-source';
import { FleetJobReader } from './sources/fleet';

export async function readSessions(home = agentDeckHome(), supplementalRows?: readonly LiveSession[]): Promise<LiveSession[]> {
  const [stored, recent, supplemental] = await Promise.all([
    readStoredSessions(home), recentEvents(home, 300), supplementalRows ?? new SupplementalSessionReader().read(),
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
    if (hook.isSubagent || log.isSubagent) row.isSubagent = true;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.last.occurredAt.localeCompare(a.last.occurredAt));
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

function sessionKey(row: LiveSession): string {
  return `${row.provider}:${row.sessionId}`;
}
