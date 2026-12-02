import { MultiAccountProvider } from './accounts';
import { AgentEvent, Provider } from './events';
import { AntigravityQuotaPool, QuotaResetWindow, quotaPoolName, quotaWindowName } from './quotas';

export type AlertCategory = 'completion' | 'input' | 'failure' | 'quotaReset' | 'lowQuota' | 'autoSwitch';
export type AlertDelivery = 'disabled' | 'muted' | 'focused' | 'filtered' | 'short-turn' | 'queued' | 'sending' | 'sent' | 'failed';

export interface AlertSettings {
  desktopEnabled: boolean;
  muted: boolean;
  sound: boolean;
  suppressWhenEditorFocused: boolean;
  minimumDurationSeconds: number;
  completion: boolean;
  input: boolean;
  failure: boolean;
  quotaReset: boolean;
  lowQuota: boolean;
  autoSwitch: boolean;
}

export interface QuotaResetEvent {
  kind: 'quota.reset';
  provider: Provider;
  occurredAt: string;
  window: QuotaResetWindow;
  resetsAt: string;
  accountId?: string;
  accountLabel?: string;
  pool?: AntigravityQuotaPool;
}

export interface LowQuotaEvent extends Omit<QuotaResetEvent, 'kind'> {
  kind: 'quota.low';
  usedPercent: number;
  thresholdLeft: number;
}

export interface AutoSwitchEvent {
  kind: 'account.switched';
  provider: MultiAccountProvider;
  switchId: string;
  fromAccountLabel?: string;
  toAccountLabel: string;
  reason: 'manual' | 'auto';
  occurredAt: string;
}

export type AlertEvent = AgentEvent | QuotaResetEvent | LowQuotaEvent | AutoSwitchEvent;

export const lowQuotaThresholds = [20, 5] as const;

export interface AlertRecord {
  id: string;
  event: AlertEvent;
  category: AlertCategory;
  delivery: AlertDelivery;
}

export interface AlertSnapshot {
  settings: AlertSettings;
  history: AlertRecord[];
}

const providerNames: Record<Provider, string> = {
  antigravity: 'Antigravity', claude: 'Claude Code', codex: 'Codex',
  copilot: 'GitHub Copilot', cursor: 'Cursor', kimi: 'Kimi Code',
};

export function alertCategory(kind: AgentEvent['kind']): AlertCategory | undefined {
  if (kind === 'agent.finished') return 'completion';
  if (kind === 'agent.needsInput' || kind === 'agent.idle') return 'input';
  if (kind === 'agent.failed' || kind === 'tool.failed') return 'failure';
}

export function alertText(event: AlertEvent): { title: string; body: string } {
  const account = 'accountLabel' in event && event.accountLabel ? ` (${event.accountLabel})` : '';
  const title = `AgentDeck · ${providerNames[event.provider]}${account}`;
  if (event.kind === 'quota.reset') {
    const window = event.pool ? `${quotaPoolName(event.pool)} ${quotaWindowName(event.window)}` : quotaWindowName(event.window);
    return { title, body: `${window} usage window reached its scheduled reset.` };
  }
  if (event.kind === 'quota.low') {
    const remaining = Math.round((100 - event.usedPercent) * 10) / 10;
    const window = event.pool ? `${quotaPoolName(event.pool)} ${quotaWindowName(event.window)}` : quotaWindowName(event.window);
    return { title, body: `${window} quota has ${remaining}% left.` };
  }
  if (event.kind === 'account.switched') {
    const action = event.reason === 'auto' ? 'Automatically switched' : 'Switched';
    const from = event.fromAccountLabel ? ` from “${event.fromAccountLabel}”` : '';
    return { title, body: `${action}${from} to “${event.toAccountLabel}”.` };
  }
  const messages: Partial<Record<AgentEvent['kind'], string>> = {
    'agent.finished': event.parentSessionId ? 'Subagent finished.' : 'Turn finished.',
    'agent.needsInput': 'Waiting for input or approval.',
    'agent.idle': 'Session may be idle.',
    'agent.failed': event.parentSessionId ? 'Subagent failed.' : 'Turn failed.',
    'tool.failed': 'A tool failed.',
  };
  return { title, body: messages[event.kind] ?? 'Session activity.' };
}
