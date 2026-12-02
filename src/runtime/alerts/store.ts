import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { AlertRecord, AlertSettings, AlertSnapshot } from '../../shared/alerts';
import { isAntigravityQuotaPool } from '../../shared/quotas';
import { errorCode, json, object, RuntimeError, writeAtomically } from '../files';
import { LockBusyError, withFileLock } from '../locks';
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
}

export function alertPath(home = agentDeckHome()): string {
  return join(home, 'alerts.json');
}

export async function readAlerts(home = agentDeckHome()): Promise<AlertSnapshot> {
  const { settings, history } = await readStoredAlerts(home);
  return { settings, history };
}

async function readStoredAlerts(home: string): Promise<StoredAlerts> {
  let source: string;
  try {
    source = await readFile(alertPath(home), 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { settings: { ...defaults }, history: [], lowQuotaCycles: [] };
    throw error;
  }

  const state = object(JSON.parse(source));
  if (!state || !Array.isArray(state.history)) throw new RuntimeError('AgentDeck alert history has an invalid format.');
  const history = state.history.filter(isAlertRecord).slice(0, historyLimit);
  const lowQuotaCycles = Array.isArray(state.lowQuotaCycles) ? state.lowQuotaCycles.filter(isLowQuotaCycle).slice(0, lowQuotaCycleLimit) : [];
  return { settings: { ...defaults, ...settingsPatch(state.settings) }, history, lowQuotaCycles };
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

function settingsPatch(input: unknown): Partial<AlertSettings> {
  const values = object(input);
  if (!values) throw new RuntimeError('Expected an object containing alert settings.');
  const patch: Partial<AlertSettings> = {};
  for (const [key, value] of Object.entries(values)) {
    if (key === 'minimumDurationSeconds') {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 3600) {
        throw new RuntimeError('Minimum turn duration must be a whole number from 0 to 3600 seconds.');
      }
      patch[key] = value;
    } else if (key === 'desktopEnabled' || key === 'muted' || key === 'sound' || key === 'suppressWhenEditorFocused' ||
      key === 'completion' || key === 'input' || key === 'failure' || key === 'quotaReset' || key === 'lowQuota' || key === 'autoSwitch') {
      if (typeof value !== 'boolean') throw new RuntimeError('Alert toggles require a boolean value.');
      patch[key] = value;
    } else {
      throw new RuntimeError('Unknown alert setting.');
    }
  }
  return patch;
}

export async function editAlerts<T>(home: string, edit: (state: StoredAlerts) => Promise<{ value: T; changed: boolean }>): Promise<T> {
  const path = alertPath(home);
  for (let attempt = 0; ; attempt++) {
    try {
      return await withFileLock(`${path}.lock`, async () => {
        const state = await readStoredAlerts(home);
        const { value, changed } = await edit(state);
        if (changed) {
          state.history.length = Math.min(state.history.length, historyLimit);
          await writeAtomically(path, json(state));
        }
        return value;
      });
    } catch (error) {
      if (!(error instanceof LockBusyError) || attempt >= 7) throw error;
      await setTimeout(20 + attempt * 5);
    }
  }
}
