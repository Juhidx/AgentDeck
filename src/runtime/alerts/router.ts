import { randomUUID } from 'node:crypto';
import { AlertCategory, AlertDelivery, AlertRecord, AlertSettings, AutoSwitchEvent, LowQuotaEvent, QuotaResetEvent, RelayJobEvent,
  activeAlertSnooze, alertCategory, lowQuotaThresholds } from '../../shared/alerts';
import { AgentEvent, isPromptEvent, subagentLifecycleEvent } from '../../shared/events';
import { resetJitterMs, sameQuotaReset } from '../../shared/quotas';
import { recentEvents } from '../event-store';
import { hasFocusedEditor } from '../focus';
import { agentDeckHome } from '../paths';
import { readSessionEvents } from '../session-store';
import { editAlerts, hasLowQuotaCycleFor, LowQuotaCycle, lowQuotaCycleLimit, relayAlertId } from './store';

const permissionOverlapMs = 3000;

export async function routeAgentEvent(event: AgentEvent, home = agentDeckHome(), now = Date.now()): Promise<AlertRecord | undefined> {
  const category = alertCategory(event.kind);
  if (!category) return;
  const [focused, duration] = await Promise.all([hasFocusedEditor(home),
    category === 'completion' ? turnDuration(event, home) : undefined]);

  return editAlerts(home, async state => {
    const duplicate = state.history.find(record => 'sessionId' in record.event && sameAlert(record.event, event));
    if (duplicate && 'sessionId' in duplicate.event) {
      // Capture the tool ID when the richer permission event arrives after a generic notification.
      const enrich = !duplicate.event.toolCallId && !!event.toolCallId;
      if (enrich) duplicate.event = event;
      return { value: undefined, changed: enrich };
    }

    const delivery = deliveryFor(category, state.settings, focused, duration, now);
    const alert: AlertRecord = { id: randomUUID(), event, category, delivery };
    state.history.unshift(alert);
    return { value: alert, changed: true };
  });
}

export interface LowQuotaReading {
  event: Omit<LowQuotaEvent, 'thresholdLeft'>;
  scope: string;
  /** Present only when this reading is verified to belong to the current file account. */
  profileScope?: string;
}

export async function routeLowQuotaReadings(readings: readonly LowQuotaReading[], home: string, now: number): Promise<AlertRecord[]> {
  if (!readings.length) return [];
  const hasBreach = readings.some(reading => 100 - reading.event.usedPercent <= lowQuotaThresholds[0]);
  if (!hasBreach) {
    const adoptionScopes = new Set<string>();
    for (const reading of readings) {
      if (!reading.profileScope) continue;
      adoptionScopes.add(reading.scope);
      adoptionScopes.add(reading.profileScope);
    }
    if (!adoptionScopes.size || !(await hasLowQuotaCycleFor(home, adoptionScopes, now))) return [];
  }
  const focused = await hasFocusedEditor(home);
  return editAlerts(home, async state => {
    const category = 'lowQuota';
    const cycles = state.lowQuotaCycles.filter(cycle => cycle.resetsAt >= now - resetJitterMs);
    let changed = cycles.length !== state.lowQuotaCycles.length;
    let delivery: AlertDelivery | undefined;
    const alerts: AlertRecord[] = [];
    for (const reading of readings) {
      const { event, scope, profileScope } = reading;
      const resetsAt = Date.parse(event.resetsAt);
      if (profileScope && adoptProfileCycles(cycles, state.history, reading, profileScope, resetsAt)) changed = true;
      const fresh = lowQuotaThresholds.filter(threshold => 100 - event.usedPercent <= threshold &&
        !cycles.some(cycle => cycle.thresholdLeft === threshold && sameQuotaReset(cycle.resetsAt, resetsAt) &&
          (cycle.scope === scope || (!event.accountId && cycle.profileScope === scope))));
      const thresholdLeft = fresh.at(-1);
      if (thresholdLeft === undefined) continue;

      delivery ??= suppressed(category, state.settings, focused, now) ?? 'queued';
      const id = randomUUID();
      cycles.unshift(...fresh.map(threshold => ({
        scope, resetsAt, thresholdLeft: threshold, alertId: id, ...(profileScope && { profileScope }),
      })));
      const alert: AlertRecord = { id, event: { ...event, thresholdLeft }, category, delivery };
      state.history.unshift(alert);
      alerts.push(alert);
      changed = true;
    }
    // Keep deduplication markers after the bounded visible history rotates.
    state.lowQuotaCycles = cycles.slice(0, lowQuotaCycleLimit);
    return { value: alerts, changed };
  });
}

function adoptProfileCycles(cycles: LowQuotaCycle[], history: AlertRecord[], reading: LowQuotaReading,
  profileScope: string, resetsAt: number): boolean {
  const { event, scope } = reading;
  const matching = cycles.filter(cycle => (cycle.scope === scope || cycle.scope === profileScope) &&
    sameQuotaReset(cycle.resetsAt, resetsAt));
  const named = new Set(matching.filter(cycle => cycle.scope === scope).map(cycle => cycle.thresholdLeft));
  let changed = false;
  for (const cycle of matching) {
    if (cycle.scope === scope) {
      if (cycle.profileScope === profileScope) continue;
      cycle.profileScope = profileScope;
    } else if (named.has(cycle.thresholdLeft)) {
      cycles.splice(cycles.indexOf(cycle), 1);
    } else {
      // Move the marker so a different account with the same deadline can still warn independently.
      cycle.scope = scope;
      cycle.profileScope = profileScope;
      named.add(cycle.thresholdLeft);
      const alert = cycle.alertId && history.find(record => record.id === cycle.alertId);
      if (alert && alert.event.kind === 'quota.low' && !alert.event.accountId && event.accountId) {
        alert.event.accountId = event.accountId;
        if (event.accountLabel) alert.event.accountLabel = event.accountLabel;
      }
    }
    changed = true;
  }
  return changed;
}

export async function routeQuotaReset(id: string, event: QuotaResetEvent, home: string, now = Date.now()): Promise<AlertRecord> {
  return (await routeOnce(id, event, 'quotaReset', home, now)).alert;
}

export async function routeAutoSwitch(event: AutoSwitchEvent, home: string): Promise<AlertRecord> {
  return (await routeOnce(event.switchId, event, 'autoSwitch', home)).alert;
}

export async function routeRelayJob(event: RelayJobEvent, home: string): Promise<AlertRecord | undefined> {
  const { alert, created } = await routeOnce(relayAlertId(event.jobId, event.status), event, 'relayJob', home);
  if (created) return alert;
}

async function routeOnce(id: string, event: QuotaResetEvent | AutoSwitchEvent | RelayJobEvent,
  category: 'quotaReset' | 'autoSwitch' | 'relayJob',
  home: string, now = Date.now()): Promise<{ alert: AlertRecord; created: boolean }> {
  const focused = await hasFocusedEditor(home);
  return editAlerts<{ alert: AlertRecord; created: boolean }>(home, async state => {
    const previous = state.history.find(record => record.id === id);
    if (previous) return { value: { alert: previous, created: false }, changed: false };
    const delivery = suppressed(category, state.settings, focused, now) ?? 'queued';
    const alert: AlertRecord = { id, event, category, delivery };
    state.history.unshift(alert);
    return { value: { alert, created: true }, changed: true };
  });
}

function sameAlert(previous: AgentEvent, current: AgentEvent): boolean {
  if (previous.provider !== current.provider || previous.sessionId !== current.sessionId || previous.kind !== current.kind) return false;
  const currentLifecycle = subagentLifecycleEvent(current);
  const previousLifecycle = subagentLifecycleEvent(previous);
  if (currentLifecycle !== previousLifecycle) return false;
  if (currentLifecycle && current.parentSessionId && current.parentSessionId === previous.parentSessionId) return true;
  if (current.dedupeId && previous.dedupeId) return current.dedupeId === previous.dedupeId;
  if (current.toolCallId && previous.toolCallId) return current.toolCallId === previous.toolCallId;
  if (current.turnId && previous.turnId && current.turnId !== previous.turnId) return false;
  if (current.kind === 'agent.needsInput') {
    return current.provider === 'claude' && current.sourceEvent !== previous.sourceEvent &&
      Math.abs(Date.parse(current.occurredAt) - Date.parse(previous.occurredAt)) <= permissionOverlapMs;
  }
  if (current.kind === 'tool.failed') return false;
  if (current.turnId && previous.turnId) return current.turnId === previous.turnId;
  return false;
}

function suppressed(category: AlertCategory, settings: AlertSettings, focused: boolean, now: number): AlertDelivery | undefined {
  if (settings.muted || activeAlertSnooze(settings, now)) return 'muted';
  if (!settings[category]) return 'filtered';
  if (!settings.desktopEnabled) return 'disabled';
  if (settings.suppressWhenEditorFocused && focused) return 'focused';
}

function deliveryFor(category: AlertCategory, settings: AlertSettings, focused: boolean, duration: number | undefined,
  now: number): AlertDelivery {
  const reason = suppressed(category, settings, focused, now);
  if (reason) return reason;
  if (duration !== undefined && settings.minimumDurationSeconds > 0 && duration < settings.minimumDurationSeconds) return 'short-turn';
  return 'queued';
}

async function turnDuration(event: AgentEvent, home: string): Promise<number | undefined> {
  const stored = await readSessionEvents(event, home).catch(() => []);
  return elapsedTurn(event, stored) ??
    elapsedTurn(event, await recentEvents(home, 100, { maintain: false }).catch(() => []));
}

function elapsedTurn(event: AgentEvent, events: AgentEvent[]): number | undefined {
  const finished = Date.parse(event.occurredAt);
  for (const earlier of events.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt))) {
    const time = Date.parse(earlier.occurredAt);
    if (time >= finished || earlier.provider !== event.provider || earlier.sessionId !== event.sessionId) continue;
    if (earlier.turnId && event.turnId && earlier.turnId !== event.turnId) continue;
    if (earlier.kind === 'agent.finished' || earlier.kind === 'agent.failed' ||
        earlier.kind === 'agent.interrupted' || earlier.kind === 'session.ended') return;
    if (isPromptEvent(earlier) || earlier.sourceEvent.toLowerCase() === 'subagentstart') return (finished - time) / 1000;
  }
}

export async function claimAlert(id: string, home: string, now = Date.now()): Promise<{ alert: AlertRecord; sound: boolean } | undefined> {
  const focused = await hasFocusedEditor(home);
  return editAlerts(home, async state => {
    const alert = state.history.find(record => record.id === id);
    if (alert?.delivery !== 'queued') return { value: undefined, changed: false };
    const reason = suppressed(alert.category, state.settings, focused, now);
    alert.delivery = reason ?? 'sending';
    return { value: reason ? undefined : { alert, sound: state.settings.sound }, changed: true };
  });
}

export async function finishAlert(id: string, delivery: 'sent' | 'failed', home: string): Promise<void> {
  await editAlerts(home, async state => {
    const alert = state.history.find(record => record.id === id);
    if (alert?.delivery !== 'sending' && alert?.delivery !== 'queued') return { value: undefined, changed: false };
    alert.delivery = delivery;
    return { value: undefined, changed: true };
  });
}
