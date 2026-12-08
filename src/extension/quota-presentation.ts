import { safeAccountLabel } from '../runtime/private-text';
import { PROVIDER_CATALOG } from '../shared/providers';
import { activeQuotaAccount, calculateQuotaPace, displayedQuotaPercent, localQuotaWindows, quotaPoolName, quotaResetTiming, quotaSeriesKey, quotaWarning, quotaWindowName,
  resetWindow, type AccountQuotaCardSnapshot, type QuotaPace, type QuotaPercentMode, type QuotaProvider, type QuotaSample, type QuotaWindow,
  type UsageQuotaSnapshot } from '../shared/quotas';

export type QuotaReading = UsageQuotaSnapshot | AccountQuotaCardSnapshot;
export type QuotaHistories = ReadonlyMap<QuotaReading, readonly QuotaSample[]>;

export function quotaSummaryText(
  profiles: ReadonlyMap<QuotaProvider, UsageQuotaSnapshot>,
  accounts: readonly AccountQuotaCardSnapshot[],
  mode: QuotaPercentMode,
  now = Date.now(),
): string {
  const sections: string[] = [];
  for (const { id, name, quotas } of Object.values(PROVIDER_CATALOG)) {
    if (!quotas) continue;
    const saved = accounts.filter(account => account.provider === id);
    const profile = profiles.get(id);
    if (profile?.status === 'available') {
      const active = activeQuotaAccount(saved, id);
      const windows = localQuotaWindows(profile.windows, active, now);
      const label = saved.length ? `${name} (local profile)` : name;
      const resetDate = profile.provider === 'copilot' ? profile.premium.resetDate : undefined;
      if (!active || windows.length) {
        const lines = describeReading(label, windows, profile.observedAt, now, mode);
        if (resetDate) lines.push(`  Reset date ${resetDate}`);
        sections.push(lines.join('\n'));
      }
    }
    for (const account of saved) {
      const accountName = safeAccountLabel(account.accountLabel) ?? 'Saved account';
      const flags = [account.isActive && 'active', account.source === 'cached-inactive' && 'cached'].filter(Boolean);
      const label = `${name} — ${accountName}${flags.length ? ` (${flags.join(', ')})` : ''}`;
      sections.push(describeReading(label, account.windows, account.observedAt, now, mode).join('\n'));
    }
  }
  return ['AgentDeck quota summary', ...(sections.length ? sections : ['No quota readings available.'])].join('\n\n');
}

function describeReading(label: string, windows: readonly QuotaWindow[], observedAt: string | undefined,
  now: number, mode: QuotaPercentMode): string[] {
  const observed = Date.parse(observedAt ?? '');
  const heading = Number.isFinite(observed) ? `${label} · Last received ${new Date(observed).toLocaleString()}` : label;
  const lines = windows.length ? windows.map(window => describeQuotaWindow(window, now, mode)) : ['Quota unavailable'];
  return [heading, ...lines.map(line => `  ${line}`)];
}

function describeQuotaWindow(window: QuotaWindow, now: number, mode: QuotaPercentMode): string {
  const { name, bar, usage, reset } = quotaWindowDetails(window, now, mode);
  return [name, bar && `${bar} ${usage}`, reset].filter(Boolean).join(' · ');
}

export function quotaWindowDetails(window: QuotaWindow, now: number, mode: QuotaPercentMode) {
  const period = resetWindow(window.durationMinutes);
  const limit = period ? quotaWindowName(period) : window.kind === 'primary' ? 'Primary limit' : 'Secondary limit';
  const name = window.pool ? `${quotaPoolName(window.pool)} · ${limit}` : limit;
  const reset = quotaResetTiming(window.resetsAt, now);
  if (reset?.due) return { name, bar: undefined, usage: '', reset: 'Reset due' };
  const percent = displayedQuotaPercent(window.usedPercent, mode);
  const filled = Math.min(10, Math.max(0, Math.round(percent / 10)));
  const bar = `[${'#'.repeat(filled)}${'-'.repeat(10 - filled)}]`;
  const warning = quotaWarning(window.usedPercent);
  const resetLabel = reset ? `${reset.summary} (${reset.localTime})` : '';
  const alternate = mode === 'used' ? 'left' : 'used';
  const usage = `${percent}% ${mode} (${displayedQuotaPercent(window.usedPercent, alternate)}% ${alternate})`;
  return { name, bar, usage: warning ? `${usage} · ${warning}` : usage, reset: resetLabel };
}

export function projectQuotaPace(
  reading: QuotaReading,
  history: readonly QuotaSample[],
  now = Date.now(),
): Partial<Record<string, QuotaPace>> {
  const pace: Partial<Record<string, QuotaPace>> = {};
  if (!('observedAt' in reading) || !reading.observedAt) return pace;
  const observedAt = reading.observedAt;
  const claudeProfile = reading.provider === 'claude' && !('accountId' in reading);
  for (const window of reading.windows) {
    const sampleTime = claudeProfile ? claudeQuotaObservation(window, observedAt, history) : observedAt;
    const estimate = calculateQuotaPace(window, sampleTime, history, now);
    if (estimate) pace[quotaSeriesKey(window)] = estimate;
  }
  return pace;
}

function claudeQuotaObservation(window: QuotaWindow, observedAt: string, history: readonly QuotaSample[]): string {
  // Claude's status line can publish new context alongside an older quota reading.
  const resetAt = Date.parse(window.resetsAt ?? '');
  const snapshotTime = Date.parse(observedAt);
  const sample = history.filter(candidate => candidate.kind === window.kind && candidate.resetsAt === resetAt &&
    candidate.usedPercent === window.usedPercent && candidate.observedAt <= snapshotTime).at(-1);
  return sample ? new Date(sample.observedAt).toISOString() : observedAt;
}
