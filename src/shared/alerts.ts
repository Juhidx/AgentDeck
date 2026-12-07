import { MultiAccountProvider } from './accounts';
import { AgentEvent, Provider } from './events';
import { AntigravityQuotaPool, QuotaResetWindow, quotaPoolName, quotaWindowName } from './quotas';
import { PROVIDER_CATALOG } from './providers';
import { relayJobLabel, type RelayProvider, type RelayRoute, type RelayTerminalStatus } from './relay';
import { object } from './validation';

export type AlertCategory = 'completion' | 'input' | 'failure' | 'quotaReset' | 'lowQuota' | 'autoSwitch' | 'relayJob';
export type AlertDelivery = 'disabled' | 'muted' | 'focused' | 'filtered' | 'short-turn' | 'queued' | 'sending' | 'sent' | 'failed';

export interface AlertSettings {
  desktopEnabled: boolean;
  muted: boolean;
  snoozedUntil?: string;
  sound: boolean;
  suppressWhenEditorFocused: boolean;
  minimumDurationSeconds: number;
  completion: boolean;
  input: boolean;
  failure: boolean;
  quotaReset: boolean;
  lowQuota: boolean;
  autoSwitch: boolean;
  relayJob: boolean;
}

export type AlertQuietSettings = Pick<AlertSettings, 'muted' | 'snoozedUntil'>;

export function activeAlertSnooze(settings: Pick<AlertQuietSettings, 'snoozedUntil'>, now = Date.now()): string | undefined {
  const until = settings.snoozedUntil;
  if (until === 'indefinite' || (until && Date.parse(until) > now)) return until;
}

export function isSnoozeMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function parseAlertSettingsPatch(input: unknown, strict = true): { patch: Partial<AlertSettings>; issue?: string } {
  const patch: Partial<AlertSettings> = {};
  const values = object(input);
  if (!values && strict) return { patch, issue: 'Expected an object containing alert settings.' };
  for (const [key, value] of Object.entries(values ?? {})) {
    if (key === 'minimumDurationSeconds') {
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 3600) patch[key] = value;
      else if (strict) return { patch, issue: 'Minimum turn duration must be a whole number from 0 to 3600 seconds.' };
    } else if (key === 'desktopEnabled' || key === 'muted' || key === 'sound' || key === 'suppressWhenEditorFocused' ||
      key === 'completion' || key === 'input' || key === 'failure' || key === 'quotaReset' || key === 'lowQuota' ||
      key === 'autoSwitch' || key === 'relayJob') {
      if (typeof value === 'boolean') patch[key] = value;
      else if (strict) return { patch, issue: 'Alert toggles require a boolean value.' };
    } else if (strict) {
      return { patch, issue: 'Unknown alert setting.' };
    }
  }
  return { patch };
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

export interface RelayJobEvent {
  kind: 'relay.job';
  provider: RelayProvider;
  route: RelayRoute;
  jobId: string;
  status: RelayTerminalStatus;
  occurredAt: string;
}

export type AlertEvent = AgentEvent | QuotaResetEvent | LowQuotaEvent | AutoSwitchEvent | RelayJobEvent;

export { lowQuotaThresholds } from './quotas';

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

export function alertCategory(kind: AgentEvent['kind']): AlertCategory | undefined {
  if (kind === 'agent.finished') return 'completion';
  if (kind === 'agent.needsInput' || kind === 'agent.idle') return 'input';
  if (kind === 'agent.failed' || kind === 'tool.failed') return 'failure';
}

export function alertText(event: AlertEvent): { title: string; body: string } {
  const account = 'accountLabel' in event && event.accountLabel ? ` (${event.accountLabel})` : '';
  const title = `AgentDeck · ${PROVIDER_CATALOG[event.provider].name}${account}`;
  if (event.kind === 'relay.job') return { title, body: `${relayJobLabel(event.status)}.` };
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
