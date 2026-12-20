import { join } from 'node:path';
import { activeAlertSnooze, alertCategory, AlertDelivery, AlertRecord, AlertSettings, AlertSnapshot,
  isSnoozeMinutes, parseAlertSettingsPatch } from '../../shared/alerts';
import { eventIdentifier, isProvider, relayJobIdentifier } from '../../shared/events';
import { isAntigravityQuotaPool, resetJitterMs } from '../../shared/quotas';
import { isRelayRoute, isRelayTerminalStatus, providerForRoute, type RelayTerminalStatus } from '../../shared/relay';
import { isoFromMillis, isoTimestamp } from '../../shared/validation';
import { errorCode, json, object, RuntimeError, writeAtomically } from '../files';
import { CorruptJsonStateError, readJsonState } from '../json-state';
import { withFileLock } from '../locks';
import { agentDeckHome } from '../paths';
import { FileReadCache } from '../read-cache';
import { isQuotaAccountId, quotaAccountLabel } from '../quota-scope';
import { redactCredentials } from '../private-text';
import { parseStoredEvent } from '../stored-event';

const defaults: AlertSettings = {
  desktopEnabled: false, muted: false, sound: false, suppressWhenEditorFocused: false, minimumDurationSeconds: 0,
  completion: true, input: true, failure: true, quotaReset: true, lowQuota: true, autoSwitch: true, relayJob: true,
};

const historyLimit = 200;
// Keep two threshold markers per window across both supported file account vaults.
export const lowQuotaCycleLimit = 12_288;
const deliveries: ReadonlySet<unknown> = new Set<AlertDelivery>([
  'disabled', 'muted', 'focused', 'filtered', 'short-turn', 'queued', 'sending', 'sent', 'failed',
]);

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

const storedAlertsCache = new FileReadCache<StoredAlerts>(8);

export function alertPath(home = agentDeckHome()): string {
  return join(home, 'alerts.json');
}

export async function hasLowQuotaCycleFor(home: string, scopes: ReadonlySet<string>, now: number): Promise<boolean> {
  if (!scopes.size) return false;
  const path = alertPath(home);
  try {
    const stored = await storedAlertsCache.read(path, () => readStoredAlerts(path));
    if (!stored) return false;
    return stored.lowQuotaCycles.some(cycle =>
      cycle.resetsAt >= now - resetJitterMs &&
      (scopes.has(cycle.scope) || (cycle.profileScope !== undefined && scopes.has(cycle.profileScope))),
    );
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    // Let the locked edit path handle corrupt or unreadable alert files.
    return true;
  }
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
  const history = state.history.filter(isAlertRecord).slice(0, historyLimit).map(sanitizedAlert);
  const lowQuotaCycles = Array.isArray(state.lowQuotaCycles) ? state.lowQuotaCycles.filter(isLowQuotaCycle).slice(0, lowQuotaCycleLimit) : [];
  const storedSettings = object(state.settings);
  const storedSnooze = storedSettings?.snoozedUntil;
  const snoozedUntil = storedSnooze === 'indefinite' ? storedSnooze : isoTimestamp(storedSnooze);
  const settings = { ...defaults, ...parseAlertSettingsPatch(storedSettings, false).patch, ...(snoozedUntil && { snoozedUntil }) };
  const unknownSettings = Object.fromEntries(Object.entries(storedSettings ?? {})
    .filter(([key]) => key !== 'snoozedUntil' && !Object.hasOwn(defaults, key)));
  return { settings, history, lowQuotaCycles, unknownSettings };
}

function sanitizedAlert({ id, event, category, delivery }: AlertRecord): AlertRecord {
  const { kind, occurredAt, provider } = event;
  const base = { kind, occurredAt, provider };
  if (event.kind === 'relay.job') {
    const { jobId, route, status } = event;
    return { id, category, delivery, event: { ...base, kind: event.kind, provider: event.provider, jobId, route, status } };
  }
  if (event.kind === 'account.switched') {
    const { switchId, fromAccountLabel, toAccountLabel, reason } = event;
    return { id, category, delivery, event: {
      kind: event.kind, occurredAt, provider: event.provider, switchId, toAccountLabel, reason,
      ...(fromAccountLabel && { fromAccountLabel }),
    } };
  }
  if (event.kind === 'quota.reset' || event.kind === 'quota.low') {
    const { window, resetsAt, accountId, accountLabel, pool } = event;
    const quota = { ...base, window, resetsAt, ...(accountId && { accountId }), ...(accountLabel && { accountLabel }), ...(pool && { pool }) };
    return { id, category, delivery, event: event.kind === 'quota.reset' ? { ...quota, kind: event.kind } :
      { ...quota, kind: event.kind, usedPercent: event.usedPercent, thresholdLeft: event.thresholdLeft } };
  }
  const activity = parseStoredEvent(event)!;
  const { projectLabel: _projectLabel, relayJobId: _relayJobId, ...safeActivity } = activity;
  return { id, category, delivery, event: safeActivity };
}

function isLowQuotaCycle(value: unknown): value is LowQuotaCycle {
  const entry = object(value);
  return !!entry && typeof entry.scope === 'string' && /^[a-f0-9]{64}$/.test(entry.scope) &&
    (entry.profileScope === undefined || (typeof entry.profileScope === 'string' && /^[a-f0-9]{64}$/.test(entry.profileScope))) &&
    (entry.alertId === undefined || eventIdentifier(entry.alertId) !== undefined) &&
    typeof entry.thresholdLeft === 'number' && entry.thresholdLeft >= 0 && entry.thresholdLeft <= 100 &&
    typeof entry.resetsAt === 'number' && Number.isFinite(entry.resetsAt);
}

function isAlertRecord(value: unknown): value is AlertRecord {
  const record = object(value);
  const event = object(record?.event);
  if (!record || !eventIdentifier(record.id) || !deliveries.has(record.delivery) ||
      !event || !isProvider(event.provider) || !validDate(event.occurredAt)) return false;
  if (event.kind === 'relay.job') {
    const jobId = relayJobIdentifier(event.jobId);
    return record.category === 'relayJob' && jobId !== undefined &&
      isRelayRoute(event.route) && providerForRoute(event.route) === event.provider && isRelayTerminalStatus(event.status) &&
      record.id === relayAlertId(jobId, event.status);
  }
  if (event.kind === 'quota.reset') {
    return record.category === 'quotaReset' && (event.window === 'five-hour' || event.window === 'weekly') && validDate(event.resetsAt) &&
      validAccountFields(event) && (event.pool === undefined || (event.provider === 'antigravity' && isAntigravityQuotaPool(event.pool)));
  }
  if (event.kind === 'quota.low') {
    return record.category === 'lowQuota' && (event.window === 'five-hour' || event.window === 'weekly') &&
      validDate(event.resetsAt) && typeof event.usedPercent === 'number' && event.usedPercent >= 0 && event.usedPercent <= 100 &&
      (event.pool === undefined || (event.provider === 'antigravity' && isAntigravityQuotaPool(event.pool))) &&
      validAccountFields(event) && typeof event.thresholdLeft === 'number' && event.thresholdLeft >= 0 && event.thresholdLeft <= 100;
  }
  if (event.kind === 'account.switched') {
    return record.category === 'autoSwitch' && typeof event.switchId === 'string' && /^[a-f\d]{64}$/.test(event.switchId) &&
      record.id === event.switchId && (event.provider === 'codex' || event.provider === 'claude' || event.provider === 'antigravity') &&
      (event.reason === 'auto' || event.reason === 'manual') && isSwitchLabel(event.toAccountLabel) &&
      (event.fromAccountLabel === undefined || isSwitchLabel(event.fromAccountLabel));
  }
  const activity = parseStoredEvent(event);
  return activity !== undefined && alertCategory(activity.kind) === record.category &&
    (!Object.hasOwn(event, 'turnId') || !!activity.turnId) &&
    (!Object.hasOwn(event, 'toolCallId') || !!activity.toolCallId) &&
    (!Object.hasOwn(event, 'parentSessionId') || !!activity.parentSessionId) &&
    (!Object.hasOwn(event, 'dedupeId') || !!activity.dedupeId);
}

function validDate(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

export function relayAlertId(jobId: string, status: RelayTerminalStatus): string {
  return `relay-${jobId}-${status}`;
}

function validAccountFields(event: Record<string, unknown>): boolean {
  const { accountId, accountLabel } = event;
  if (accountId === undefined) return accountLabel === undefined;
  return isQuotaAccountId(accountId) && (accountLabel === undefined ||
    (typeof accountLabel === 'string' && quotaAccountLabel(accountLabel, accountId) === accountLabel));
}

function isSwitchLabel(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 &&
    !/[\p{Cc}\p{Cf}]/u.test(value) && redactCredentials(value) === value;
}

export async function updateAlertSettings(update: unknown, home = agentDeckHome()): Promise<AlertSettings> {
  const { patch, issue } = parseAlertSettingsPatch(update);
  if (issue) throw new RuntimeError(issue);
  return editAlerts(home, async state => {
    if (Object.keys(patch).length === 0) return { value: state.settings, changed: false };
    state.settings = { ...state.settings, ...patch };
    return { value: state.settings, changed: true };
  });
}

export async function toggleAlertSnooze(duration?: unknown, home = agentDeckHome(), clock = Date.now): Promise<AlertSettings> {
  if (duration !== undefined && duration !== 'indefinite' && !isSnoozeMinutes(duration)) {
    throw new RuntimeError('Snooze duration must be a positive whole number of minutes or indefinite.');
  }
  return editAlerts(home, async state => {
    const now = clock();
    if (duration === 'indefinite') {
      state.settings.snoozedUntil = duration;
    } else if (duration !== undefined) {
      const deadline = isoFromMillis(now + duration * 60_000);
      if (!deadline) throw new RuntimeError('Snooze duration exceeds the supported date range.');
      state.settings.snoozedUntil = deadline;
    } else {
      if (!activeAlertSnooze(state.settings, now)) state.settings.muted = !state.settings.muted;
      delete state.settings.snoozedUntil;
    }
    return { value: state.settings, changed: true };
  });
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
