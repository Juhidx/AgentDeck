import type { AgentEvent } from '../../shared/events';
import { agentDeckHome } from '../paths';
import { readStoredSessions } from '../session-store';
import { HookActivityAnalyticsCollector } from './collector';

type HookActivityProvider = 'cursor' | 'kimi';

interface SessionPrompts {
  primary: Set<string>;
  fallback: Set<string>;
}

const promptSources = {
  cursor: { primary: 'beforeSubmitPrompt', fallback: undefined },
  kimi: { primary: 'TurnStarted', fallback: 'UserPromptSubmit' },
} as const;

export class StoredHookActivityCollector extends HookActivityAnalyticsCollector {
  constructor(
    provider: HookActivityProvider,
    private readonly home = agentDeckHome(),
    private readonly readSessions = readStoredSessions,
  ) {
    super(provider);
    this.sources = promptSources[provider];
  }

  private readonly sources: (typeof promptSources)[HookActivityProvider];

  protected async readActivity(signal: AbortSignal): Promise<{ sessions: number; turns: number }> {
    const { events } = await this.readSessions(this.home);
    signal.throwIfAborted();
    const sessions = new Map<string, SessionPrompts>();
    for (const event of events) {
      if (event.provider !== this.provider) continue;
      let prompts = sessions.get(event.sessionId);
      if (!prompts) {
        prompts = { primary: new Set(), fallback: new Set() };
        sessions.set(event.sessionId, prompts);
      }
      this.recordPrompt(event, prompts);
    }
    let turns = 0;
    // Kimi may emit both prompt callbacks for one turn without a common ID.
    // Prefer the turn-start stream when the session has it.
    for (const { primary, fallback } of sessions.values()) turns += primary.size || fallback.size;
    return { sessions: sessions.size, turns };
  }

  private recordPrompt(event: AgentEvent, prompts: SessionPrompts): void {
    if (event.kind !== 'agent.active' || event.startsTurn === false) return;
    const identity = event.turnId ? `turn:${event.turnId}` : event.dedupeId ? `event:${event.dedupeId}` : event.occurredAt;
    if (event.sourceEvent === this.sources.primary) prompts.primary.add(identity);
    if (event.sourceEvent === this.sources.fallback) prompts.fallback.add(identity);
  }
}
