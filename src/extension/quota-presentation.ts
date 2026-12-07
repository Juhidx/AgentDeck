import { calculateQuotaPace, quotaSeriesKey, type AccountQuotaCardSnapshot, type QuotaPace,
  type QuotaSample, type QuotaWindow, type UsageQuotaSnapshot } from '../shared/quotas';

export type QuotaReading = UsageQuotaSnapshot | AccountQuotaCardSnapshot;
export type QuotaHistories = ReadonlyMap<QuotaReading, readonly QuotaSample[]>;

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
