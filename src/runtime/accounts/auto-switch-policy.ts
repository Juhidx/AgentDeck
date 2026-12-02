import { AutoSwitchPolicy, AutoSwitchSettings, isDesktopRestartMode } from '../../shared/accounts';
import { AccountQuotaCardSnapshot, QuotaResetWindow, resetWindow } from '../../shared/quotas';
import { object } from '../files';

const quotaFreshnessMs = 5 * 60_000;
const limitWindows = ['weekly', 'five-hour'] as const;
type RemainingQuota = Partial<Record<QuotaResetWindow, number>>;

export function readAutoSwitchSettings(value: unknown): AutoSwitchSettings | undefined {
  const settings = object(value);
  if (!settings) return;
  const { enabled, weeklyRemainingThreshold, fiveHourRemainingThreshold, lockDurationMinutes, codexDesktopRestart } = settings;
  const { codexBackgroundTokenRefresh } = settings;
  if (typeof enabled !== 'boolean' || !percentage(weeklyRemainingThreshold) ||
      (fiveHourRemainingThreshold !== null && !percentage(fiveHourRemainingThreshold)) ||
      typeof lockDurationMinutes !== 'number' || !Number.isSafeInteger(lockDurationMinutes) || lockDurationMinutes < 0 ||
      (codexDesktopRestart !== undefined && !isDesktopRestartMode(codexDesktopRestart)) ||
      (codexBackgroundTokenRefresh !== undefined && typeof codexBackgroundTokenRefresh !== 'boolean')) return;
  return { enabled, weeklyRemainingThreshold, fiveHourRemainingThreshold, lockDurationMinutes,
    ...(codexDesktopRestart && { codexDesktopRestart }),
    ...(codexBackgroundTokenRefresh !== undefined && { codexBackgroundTokenRefresh }) };
}

export function chooseAutoSwitchAccount(cards: readonly AccountQuotaCardSnapshot[], activeId: string,
  policy: AutoSwitchPolicy, now: number): string | undefined {
  if (!policy.enabled) return;
  const active = cards.find(card => card.accountId === activeId && card.isActive);
  const activeRemaining = active && remainingQuota(active, now);
  if (!activeRemaining) return;
  const thresholds = { weekly: policy.weeklyRemainingThreshold, 'five-hour': policy.fiveHourRemainingThreshold };
  const monitored = limitWindows.flatMap(window => {
    const threshold = thresholds[window];
    return threshold !== undefined && threshold > 0 ? [{ window, threshold }] : [];
  });
  if (!monitored.some(({ window, threshold }) => (activeRemaining[window] ?? Infinity) < threshold)) return;

  const candidates = cards.flatMap(card => {
    if (card.isActive || card.accountId === activeId) return [];
    const remaining = remainingQuota(card, now);
    if (!remaining) return [];
    for (const { window, threshold } of monitored) {
      if ((remaining[window] ?? -Infinity) < threshold &&
          (remaining[window] !== undefined || activeRemaining[window] !== undefined)) return [];
    }
    return [{ accountId: card.accountId, remaining }];
  });
  candidates.sort((a, b) => remainingOrUnknown(b.remaining.weekly) - remainingOrUnknown(a.remaining.weekly) ||
    remainingOrUnknown(b.remaining['five-hour']) - remainingOrUnknown(a.remaining['five-hour']) ||
    a.accountId.localeCompare(b.accountId));
  return candidates[0]?.accountId;
}

function remainingQuota(card: AccountQuotaCardSnapshot, now: number): RemainingQuota | undefined {
  if (card.status !== 'available' || card.source !== 'oauth-api') return;
  const observed = Date.parse(card.observedAt ?? '');
  if (!Number.isFinite(observed) || observed > now || now - observed > quotaFreshnessMs) return;
  const result: RemainingQuota = {};
  for (const window of card.windows) {
    const kind = resetWindow(window.durationMinutes);
    const reset = Date.parse(window.resetsAt ?? '');
    if (kind && reset > now && percentage(window.usedPercent)) {
      result[kind] = Math.min(result[kind] ?? 100, 100 - window.usedPercent);
    }
  }
  return result;
}

function percentage(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 100;
}

function remainingOrUnknown(remaining: number | undefined): number {
  return remaining ?? -1;
}
