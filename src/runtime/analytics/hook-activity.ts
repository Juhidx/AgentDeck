import type { HookSessionActivity } from '../../shared/analytics';
import { hash } from '../files';
import { validProjectLabel } from '../project-label';
import { redactCredentials } from '../private-text';
import type { AgentEvent } from '../../shared/events';
import { agentDeckHome } from '../paths';
import { readStoredSessions } from '../session-store';
import { HookActivityAnalyticsCollector } from './collector';

type HookActivityProvider = 'cursor' | 'kimi';

interface SessionPrompts {
  primary: Map<string, number>;
  fallback: Map<string, number>;
  times: Set<number>;
  project?: string;
  parentKey?: string;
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

  protected async readActivity(signal: AbortSignal): Promise<{ sessions: number; turns: number; history: HookSessionActivity[] }> {
    const { events } = await this.readSessions(this.home);
    signal.throwIfAborted();
    const sessions = new Map<string, SessionPrompts>();
    for (const event of events) {
      if (event.provider !== this.provider) continue;
      const time = Date.parse(event.occurredAt);
      if (!Number.isFinite(time)) continue;
      let prompts = sessions.get(event.sessionId);
      if (!prompts) {
        prompts = { primary: new Map(), fallback: new Map(), times: new Set() };
        sessions.set(event.sessionId, prompts);
      }
      if (event.parentSessionId && event.parentSessionId !== event.sessionId) {
        prompts.parentKey = hash(this.provider + ':' + event.parentSessionId);
      }
      if (validProjectLabel(event.projectLabel) && redactCredentials(event.projectLabel) === event.projectLabel) {
        prompts.project = event.projectLabel;
      }
      this.recordPrompt(event, prompts, time);
    }
    let turns = 0;
    // Kimi may emit both prompt callbacks for one turn without a common ID.
    // Prefer turn starts for ambiguous callbacks, retaining distinct explicit turn IDs.
    const history: HookSessionActivity[] = [];
    for (const [id, { primary, fallback, times, parentKey, project }] of sessions) {
      const starts = primary.size ? primary : fallback;
      if (primary.size && [...primary.keys()].every(key => key.startsWith('turn:'))) {
        for (const [key, time] of fallback) {
          if (key.startsWith('turn:') && !primary.has(key)) starts.set(key, time);
        }
      }
      const turnStarts = [...starts.values()].sort((a, b) => a - b);
      turns += turnStarts.length;
      for (const time of turnStarts) times.add(time);
      if (times.size) history.push({ key: hash(this.provider + ':' + id), ...(parentKey && { parentKey }),
        project: project ?? 'Unattributed', observations: [...times].sort((a, b) => a - b), turnStarts });
    }
    return { sessions: history.length, turns, history };
  }

  private recordPrompt(event: AgentEvent, prompts: SessionPrompts, time: number): void {
    const source = event.sourceEvent === this.sources.primary ? prompts.primary :
      event.sourceEvent === this.sources.fallback ? prompts.fallback : undefined;
    if (!source || event.kind !== 'agent.active' || event.startsTurn === false) {
      prompts.times.add(time);
      return;
    }
    const identity = event.turnId ? `turn:${event.turnId}` : event.dedupeId ? `event:${event.dedupeId}` : event.occurredAt;
    source.set(identity, Math.min(time, source.get(identity) ?? time));
  }
}
