import type { AnalyticsExtensionToWebview } from '../../shared/analytics-rpc.js';
import type { AnalyticsTimelinePeriod, WeeklyEquivalentPeriod } from '../../shared/analytics.js';
import { calculateQuotaPace, quotaPaceDetails, quotaPoolName, quotaWindowName, resetWindow, type QuotaSample } from '../../shared/quotas.js';
import type { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import { keyed } from '../patch.js';
import { analyticsCard, DataTable, textNode, type UsageFormat } from './usage-components.js';

type QuotaHistoryMessage = Extract<AnalyticsExtensionToWebview, { type: 'analytics:quotaHistory' }>;
export type WeeklyValueMessage = Extract<AnalyticsExtensionToWebview, { type: 'analytics:weeklyValue' }>;

export class QuotaEvidenceView {
  private readonly table = new DataTable();
  private cachedCalendar?: { timeZone: string; formatter: Intl.DateTimeFormat };

  today(outcome: QuotaHistoryMessage['outcome'] | undefined, weekly: boolean, now = Date.now()): HTMLElement {
    const card = analyticsCard(weekly ? 'Weekly Pace' : 'Current limits');
    const samples = outcome?.status === 'available' ? outcome.samples : [];
    const windows = new Map<number, QuotaSample>();
    for (const sample of samples) {
      if (sample.observedAt > now || (weekly && sample.durationMinutes !== 10080)) continue;
      const previous = windows.get(sample.durationMinutes);
      if (!previous || sample.observedAt > previous.observedAt) windows.set(sample.durationMinutes, sample);
    }
    for (const sample of windows.values()) {
      const isWeek = sample.durationMinutes === 10080;
      const label = isWeek ? 'Weekly' : sample.durationMinutes / 60 + 'h';
      if (sample.resetsAt <= now || now - sample.observedAt > (isWeek ? 30 : 15) * 60_000) {
        card.append(textNode('p', label + ' unavailable · stale reading'));
        continue;
      }
      const pace = calculateQuotaPace({ ...sample, resetsAt: new Date(sample.resetsAt).toISOString() },
        new Date(sample.observedAt).toISOString(), samples, now);
      card.append(textNode('p', label + ' · ' + Math.round(sample.usedPercent) + '% used · ' +
        (pace?.forecast ? quotaPaceDetails(pace) : 'Pace unavailable')));
    }
    if (!windows.size) card.append(textNode('p', 'Unavailable · No current quota evidence.'));
    return card;
  }

  history(outcome: QuotaHistoryMessage['outcome'] | undefined, accountId: string, timeline: AnalyticsTimeline,
    period: AnalyticsTimelinePeriod, format: UsageFormat): HTMLElement {
    const card = keyed(analyticsCard('Quota history'), 'quota-history');
    const scope = accountId === 'all' ? 'Recorded provider profile readings' : 'Recorded readings for the selected account';
    card.append(textNode('p', scope));
    if (!outcome || outcome.status === 'unreadable') {
      card.append(textNode('p', outcome ? 'Quota history could not be read.' : 'Loading quota history…'));
      return card;
    }

    const dateTime = this.calendar(timeline.timeZone);
    const series = new Map<string, QuotaSample[]>();
    for (const row of outcome.samples) {
      if (!timeline.includes(row.observedAt, period)) continue;
      const key = `${row.kind}:${row.durationMinutes}:${row.pool ?? ''}`;
      const group = series.get(key) ?? [];
      group.push(row);
      series.set(key, group);
    }
    for (const [key, samples] of series) {
      const sorted = [...samples].sort((a, b) => b.observedAt - a.observedAt);
      const latest = sorted[0];
      if (!latest) continue;
      const window = resetWindow(latest.durationMinutes);
      const duration = window ? quotaWindowName(window) : `${format.number.format(latest.durationMinutes)} min`;
      const label = latest.pool ? `${quotaPoolName(latest.pool)} · ${duration}` : duration;
      const details = keyed(document.createElement('details'), key);
      details.append(textNode('summary', `${label} · ${format.percent.format(latest.usedPercent / 100)} used at last reading`),
        this.table.render(['Observed', 'Resets', 'Used'], sorted.map(row => [
          dateTime.format(row.observedAt), dateTime.format(row.resetsAt), format.percent.format(row.usedPercent / 100),
        ])));
      card.append(details);
    }
    if (!series.size) card.append(textNode('p', 'No recorded quota readings in this period.'));
    return card;
  }

  weekly(outcome: WeeklyValueMessage['outcome'] | undefined, timeline: AnalyticsTimeline, format: UsageFormat): HTMLElement {
    const card = keyed(analyticsCard('Weekly API-equivalent value'), 'weekly-value');
    if (!outcome || outcome.status === 'unreadable') {
      card.append(textNode('p', outcome ? 'Weekly value could not be loaded.' : 'Loading weekly value…'));
      return card;
    }
    if (outcome.status === 'unavailable') {
      card.append(textNode('p', outcome.reason === 'unverified-account'
        ? 'Weekly value requires token usage verified for the selected account.'
        : 'Weekly value is unavailable for this provider.'));
      return card;
    }
    card.append(textNode('p', outcome.scope === 'home'
      ? 'Observed provider-wide usage valued at exact built-in rates. Allowance estimates require verified account evidence.'
      : 'Observed usage and quota evidence are verified for the selected account.'));
    if (!outcome.periods.length) {
      card.append(textNode('p', 'No weekly usage has been indexed.'));
      return card;
    }
    const dateTime = this.calendar(timeline.timeZone);
    card.append(this.table.responsive(['Week starting', 'Pool', 'Observed estimate', 'Coverage', 'Allowance'],
      [...outcome.periods].reverse().map(week => this.weekRow(week, dateTime, format))));
    if (outcome.periods.some(week => week.boundaryApproximate)) {
      card.append(textNode('p', 'Some usage crosses a weekly boundary. Its assignment is approximate.'));
    }
    if (outcome.periods.some(week => week.alignment === 'monday-utc')) {
      card.append(textNode('p', 'Weeks without reset evidence begin Monday at 00:00 UTC.'));
    }
    return card;
  }

  private weekRow(week: WeeklyEquivalentPeriod, dateTime: Intl.DateTimeFormat, format: UsageFormat): string[] {
    const { usedCost, allowance } = week;
    const estimate = format.cost({ costUsd: usedCost.usd, totalTokens: usedCost.totalTokens, pricedTokens: usedCost.pricedTokens });
    const coverage = usedCost.totalTokens ? format.percent.format(usedCost.pricingCoverage) : '—';
    const allowanceLabel = allowance.status === 'estimated' ? format.amount(allowance.totalUsd) :
      (allowance.status === 'overage-excluded' ? 'Saturated pool excluded' : '—');
    return [dateTime.format(Date.parse(week.startsAt)), week.pool ? quotaPoolName(week.pool) : '—', estimate, coverage, allowanceLabel];
  }

  private calendar(timeZone: string): Intl.DateTimeFormat {
    if (this.cachedCalendar?.timeZone === timeZone) return this.cachedCalendar.formatter;
    const formatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone });
    this.cachedCalendar = { timeZone, formatter };
    return formatter;
  }
}
