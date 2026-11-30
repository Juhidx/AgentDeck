import { AgentEvent, Provider } from './events';

export type AlertCategory = 'completion' | 'input' | 'failure';
export type AlertDelivery = 'disabled' | 'muted' | 'filtered' | 'short-turn' | 'queued' | 'sending' | 'sent' | 'failed';

export interface AlertSettings {
  desktopEnabled: boolean;
  muted: boolean;
  sound: boolean;
  minimumDurationSeconds: number;
  completion: boolean;
  input: boolean;
  failure: boolean;
}

export interface AlertRecord {
  id: string;
  event: AgentEvent;
  category: AlertCategory;
  delivery: AlertDelivery;
}

export interface AlertSnapshot {
  settings: AlertSettings;
  history: AlertRecord[];
}

const providerNames: Record<Provider, string> = {
  antigravity: 'Antigravity', claude: 'Claude Code', codex: 'Codex',
  copilot: 'GitHub Copilot', cursor: 'Cursor', kimi: 'Kimi',
};

export function alertCategory(kind: AgentEvent['kind']): AlertCategory | undefined {
  if (kind === 'agent.finished') return 'completion';
  if (kind === 'agent.needsInput' || kind === 'agent.idle') return 'input';
  if (kind === 'agent.failed' || kind === 'tool.failed') return 'failure';
}

export function alertText(event: AgentEvent): { title: string; body: string } {
  const title = `AgentDeck · ${providerNames[event.provider]}`;
  const messages: Partial<Record<AgentEvent['kind'], string>> = {
    'agent.finished': event.parentSessionId ? 'Subagent finished.' : 'Turn finished.',
    'agent.needsInput': 'Waiting for input or approval.',
    'agent.idle': 'Session may be idle.',
    'agent.failed': 'Turn failed.',
    'tool.failed': 'A tool failed.',
  };
  return { title, body: messages[event.kind] ?? 'Session activity.' };
}
