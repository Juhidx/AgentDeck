import { randomUUID } from 'node:crypto';
import { AlertCategory, AlertDelivery, AlertRecord, AlertSettings, AutoSwitchEvent, LowQuotaEvent, QuotaResetEvent,
  alertCategory, lowQuotaThresholds } from '../../shared/alerts';
import { AgentEvent, isPromptEvent, subagentLifecycleEvent } from '../../shared/events';
import { resetJitterMs, sameQuotaReset } from '../../shared/quotas';
import { recentEvents } from '../event-store';
import { hasFocusedEditor } from '../focus';
import { agentDeckHome } from '../paths';
import { readSessionEvents } from '../session-store';
import { editAlerts, lowQuotaCycleLimit } from './store';

const permissionOverlapMs = 3000;

export async function routeAgentEvent(event: AgentEvent, home = agentDeckHome()): Promise<AlertRecord | undefined> {
  const category = alertCategory(event.kind);
  if (!category) return;

  return editAlerts(home, async state => {
    const duplicate = state.history.find(record => 'sessionId' in record.event && sameAlert(record.event, event));
    if (duplicate && 'sessionId' in duplicate.event) {
      // Capture the tool ID when the richer permission event arrives after a generic notification.
      const enrich = !duplicate.event.toolCallId && !!event.toolCallId;
      if (enrich) duplicate.event = event;
      return { value: undefined, changed: enrich };
    }

    const delivery = await deliveryFor(event, category, state.settings, home);
    const alert: AlertRecord = { id: randomUUID(), event, category, delivery };
    state.history.unshift(alert);
    return { value: alert, changed: true };
  });
}

export async function routeLowQuota(
  reading: Omit<LowQuotaEvent, 'thresholdLeft'>, scope: string, home: string, now: number,
): Promise<AlertRecord | undefined> {
  const breached = lowQuotaThresholds.filter(threshold => 100 - reading.usedPercent <= threshold);
  if (!breached.length) return;
  const resetsAt = Date.parse(reading.resetsAt);
  return editAlerts(home, async state => {
    const fresh = breached.filter(thresholdLeft => !state.lowQuotaCycles.some(cycle => cycle.scope === scope &&
      cycle.thresholdLeft === thresholdLeft && sameQuotaReset(cycle.resetsAt, resetsAt)));
    const thresholdLeft = fresh.at(-1);
    if (thresholdLeft === undefined) return { value: undefined, changed: false };

    // Keep deduplication markers after the bounded visible history rotates.
    const markers = fresh.map(threshold => ({ scope, thresholdLeft: threshold, resetsAt }));
    state.lowQuotaCycles = [...markers, ...state.lowQuotaCycles.filter(cycle => cycle.resetsAt >= now - resetJitterMs)]
      .slice(0, lowQuotaCycleLimit);
    const category = 'lowQuota';
    const delivery = await suppressed(category, state.settings, home) ?? 'queued';
    const alert: AlertRecord = { id: randomUUID(), event: { ...reading, thresholdLeft }, category, delivery };
    state.history.unshift(alert);
    return { value: alert, changed: true };
  });
}

export function routeQuotaReset(id: string, event: QuotaResetEvent, home: string): Promise<AlertRecord> {
  return routeOnce(id, event, 'quotaReset', home);
}

export function routeAutoSwitch(event: AutoSwitchEvent, home: string): Promise<AlertRecord> {
  return routeOnce(event.switchId, event, 'autoSwitch', home);
}

function routeOnce(id: string, event: QuotaResetEvent | AutoSwitchEvent, category: 'quotaReset' | 'autoSwitch',
  home: string): Promise<AlertRecord> {
  return editAlerts(home, async state => {
    const previous = state.history.find(record => record.id === id);
    if (previous) return { value: previous, changed: false };
    const delivery = await suppressed(category, state.settings, home) ?? 'queued';
    const alert: AlertRecord = { id, event, category, delivery };
    state.history.unshift(alert);
    return { value: alert, changed: true };
  });
}

function sameAlert(previous: AgentEvent, current: AgentEvent): boolean {
  if (previous.provider !== current.provider || previous.sessionId !== current.sessionId || previous.kind !== current.kind) return false;
  const currentLifecycle = subagentLifecycleEvent(current);
  const previousLifecycle = subagentLifecycleEvent(previous);
  if (currentLifecycle !== previousLifecycle) return false;
  if (currentLifecycle && current.parentSessionId && current.parentSessionId === previous.parentSessionId) return true;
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

async function suppressed(category: AlertCategory, settings: AlertSettings, home: string): Promise<AlertDelivery | undefined> {
  if (settings.muted) return 'muted';
  if (!settings[category]) return 'filtered';
  if (!settings.desktopEnabled) return 'disabled';
  if (settings.suppressWhenEditorFocused && await hasFocusedEditor(home)) return 'focused';
}

async function deliveryFor(event: AgentEvent, category: AlertCategory, settings: AlertSettings, home: string): Promise<AlertDelivery> {
  const reason = await suppressed(category, settings, home);
  if (reason) return reason;
  if (category === 'completion' && settings.minimumDurationSeconds > 0) {
    const duration = await turnDuration(event, home);
    if (duration !== undefined && duration < settings.minimumDurationSeconds) return 'short-turn';
  }
  return 'queued';
}

async function turnDuration(event: AgentEvent, home: string): Promise<number | undefined> {
  const stored = await readSessionEvents(event, home).catch(() => []);
  return elapsedTurn(event, stored) ?? elapsedTurn(event, await recentEvents(home, 100));
}

function elapsedTurn(event: AgentEvent, events: AgentEvent[]): number | undefined {
  const finished = Date.parse(event.occurredAt);
  for (const earlier of events.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt))) {
    const time = Date.parse(earlier.occurredAt);
    if (time >= finished || earlier.provider !== event.provider || earlier.sessionId !== event.sessionId) continue;
    if (earlier.turnId && event.turnId && earlier.turnId !== event.turnId) continue;
    if (earlier.kind === 'agent.finished' || earlier.kind === 'agent.failed' || earlier.kind === 'session.ended') return;
    if (isPromptEvent(earlier) || earlier.sourceEvent.toLowerCase() === 'subagentstart') return (finished - time) / 1000;
  }
}

export async function claimAlert(id: string, home: string): Promise<{ alert: AlertRecord; sound: boolean } | undefined> {
  return editAlerts(home, async state => {
    const alert = state.history.find(record => record.id === id);
    if (alert?.delivery !== 'queued') return { value: undefined, changed: false };
    const reason = await suppressed(alert.category, state.settings, home);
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
