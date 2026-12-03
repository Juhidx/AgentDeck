import { join } from 'node:path';
import { AlertRecord, AlertSettings, AlertSnapshot } from '../../shared/alerts';
import { isAntigravityQuotaPool } from '../../shared/quotas';
import { json, object, RuntimeError, writeAtomically } from '../files';
import { CorruptJsonStateError, readJsonState } from '../json-state';
import { withFileLock } from '../locks';
import { agentDeckHome } from '../paths';
import { isQuotaAccountId, quotaAccountLabel } from '../quota-scope';

const defaults: AlertSettings = {
  desktopEnabled: false, muted: false, sound: false, suppressWhenEditorFocused: false, minimumDurationSeconds: 0,
  completion: true, input: true, failure: true, quotaReset: true, lowQuota: true, autoSwitch: true,
};

const historyLimit = 200;
// Keep two threshold markers per window across both supported file account vaults.
export const lowQuotaCycleLimit = 12_288;

export interface LowQuotaCycle {
  scope: string;
  profileScope?: string;
  alertId?: string;
  thresholdLeft: number;
  resetsAt: number;
}

interface StoredAlerts extends AlertSnapshot {
  lowQuotaCycles: LowQuotaCycle[];
  unknownSettings?: Record<string, unknown>;
}

export function alertPath(home = agentDeckHome()): string {
  return join(home, 'alerts.json');
}

export async function readAlerts(home = agentDeckHome()): Promise<AlertSnapshot> {
  const path = alertPath(home);
  const { settings, history } = await readStoredAlerts(path).catch(error => {
    if (!(error instanceof CorruptJsonStateError)) throw error;
    return withFileLock(`${path}.lock`, () => readStoredAlerts(path, true), { retries: 7 });
  });
  return { settings, history };
}

async function readStoredAlerts(path: string, recover = false): Promise<StoredAlerts> {
  return await readJsonState(path, parseStoredAlerts, 'AgentDeck alert history has an invalid format.', recover) ??
    { settings: { ...defaults }, history: [], lowQuotaCycles: [] };
}

function parseStoredAlerts(value: unknown): StoredAlerts | undefined {
  const state = object(value);
  if (!state || !Array.isArray(state.history)) return;
  const history = state.history.filter(isAlertRecord).slice(0, historyLimit);
  const lowQuotaCycles = Array.isArray(state.lowQuotaCycles) ? state.lowQuotaCycles.filter(isLowQuotaCycle).slice(0, lowQuotaCycleLimit) : [];
  const settings = { ...defaults, ...settingsPatch(state.settings, false) };
  const unknownSettings = Object.fromEntries(Object.entries(object(state.settings) ?? {}).filter(([key]) => !Object.hasOwn(defaults, key)));
  return { settings, history, lowQuotaCycles, unknownSettings };
}

function isLowQuotaCycle(value: unknown): value is LowQuotaCycle {
  const entry = object(value);
  return !!entry && typeof entry.scope === 'string' && /^[a-f0-9]{64}$/.test(entry.scope) &&
    (entry.profileScope === undefined || (typeof entry.profileScope === 'string' && /^[a-f0-9]{64}$/.test(entry.profileScope))) &&
    (entry.alertId === undefined || typeof entry.alertId === 'string') &&
    typeof entry.thresholdLeft === 'number' && entry.thresholdLeft >= 0 && entry.thresholdLeft <= 100 &&
    typeof entry.resetsAt === 'number' && Number.isFinite(entry.resetsAt);
}

function isAlertRecord(value: unknown): value is AlertRecord {
  const record = object(value);
  const event = object(record?.event);
  if (typeof record?.id !== 'string' || typeof record.category !== 'string' || typeof record.delivery !== 'string' ||
      typeof event?.provider !== 'string' || typeof event.occurredAt !== 'string') return false;
  if (event.kind === 'quota.reset') {
    return record.category === 'quotaReset' && (event.window === 'five-hour' || event.window === 'weekly') && typeof event.resetsAt === 'string' &&
      validAccountFields(event) && (event.pool === undefined || (event.provider === 'antigravity' && isAntigravityQuotaPool(event.pool)));
  }
  if (event.kind === 'quota.low') {
    return record.category === 'lowQuota' && (event.window === 'five-hour' || event.window === 'weekly') &&
      typeof event.resetsAt === 'string' && typeof event.usedPercent === 'number' && event.usedPercent >= 0 && event.usedPercent <= 100 &&
      (event.pool === undefined || (event.provider === 'antigravity' && isAntigravityQuotaPool(event.pool))) &&
      validAccountFields(event) && typeof event.thresholdLeft === 'number' && event.thresholdLeft >= 0 && event.thresholdLeft <= 100;
  }
  if (event.kind === 'account.switched') {
    return record.category === 'autoSwitch' && typeof event.switchId === 'string' && /^[a-f\d]{64}$/.test(event.switchId) &&
      record.id === event.switchId && (event.provider === 'codex' || event.provider === 'claude' || event.provider === 'antigravity') &&
      (event.reason === 'auto' || event.reason === 'manual') && isSwitchLabel(event.toAccountLabel) &&
      (event.fromAccountLabel === undefined || isSwitchLabel(event.fromAccountLabel));
  }
  return typeof event.sessionId === 'string' && typeof event.kind === 'string' && typeof event.sourceEvent === 'string';
}

function validAccountFields(event: Record<string, unknown>): boolean {
  const { accountId, accountLabel } = event;
  if (accountId === undefined) return accountLabel === undefined;
  return isQuotaAccountId(accountId) && (accountLabel === undefined ||
    (typeof accountLabel === 'string' && quotaAccountLabel(accountLabel, accountId) === accountLabel));
}

function isSwitchLabel(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 160;
}

export async function updateAlertSettings(update: unknown, home = agentDeckHome()): Promise<AlertSettings> {
  const patch = settingsPatch(update);
  return editAlerts(home, async state => {
    if (Object.keys(patch).length === 0) return { value: state.settings, changed: false };
    state.settings = { ...state.settings, ...patch };
    return { value: state.settings, changed: true };
  });
}

function settingsPatch(input: unknown, strict = true): Partial<AlertSettings> {
  const values = object(input);
  if (!values && strict) throw new RuntimeError('Expected an object containing alert settings.');
  const patch: Partial<AlertSettings> = {};
  for (const [key, value] of Object.entries(values ?? {})) {
    if (key === 'minimumDurationSeconds') {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 3600) {
        if (strict) throw new RuntimeError('Minimum turn duration must be a whole number from 0 to 3600 seconds.');
        continue;
      }
      patch[key] = value;
    } else if (key === 'desktopEnabled' || key === 'muted' || key === 'sound' || key === 'suppressWhenEditorFocused' ||
      key === 'completion' || key === 'input' || key === 'failure' || key === 'quotaReset' || key === 'lowQuota' || key === 'autoSwitch') {
      if (typeof value !== 'boolean') {
        if (strict) throw new RuntimeError('Alert toggles require a boolean value.');
        continue;
      }
      patch[key] = value;
    } else if (strict) {
      throw new RuntimeError('Unknown alert setting.');
    }
  }
  return patch;
}

export async function editAlerts<T>(home: string, edit: (state: StoredAlerts) => Promise<{ value: T; changed: boolean }>): Promise<T> {
  const path = alertPath(home);
  return withFileLock(`${path}.lock`, async () => {
    const state = await readStoredAlerts(path, true);
    const { value, changed } = await edit(state);
    if (changed) {
      state.history.length = Math.min(state.history.length, historyLimit);
      const { settings, unknownSettings, ...history } = state;
      await writeAtomically(path, json({ settings: { ...unknownSettings, ...settings }, ...history }));
    }
    return value;
  }, { retries: 7 });
}
