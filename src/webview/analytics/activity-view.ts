import { activityCoverage, activityTimeline, type ActivityScale } from '../../shared/activity-timeline.js';
import type { AnalyticsTimelinePeriod, CopilotPremiumObservation, HookSessionActivity } from '../../shared/analytics.js';
import type { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import { analyticsCard, DataTable, textNode, type UsageFormat } from './usage-components.js';

const headings = { hour: 'Hour', day: 'Day', month: 'Month', session: 'Session', project: 'Project' };

export function hookActivity(rows: readonly HookSessionActivity[], timeline: AnalyticsTimeline, period: AnalyticsTimelinePeriod,
  scale: ActivityScale, format: UsageFormat): HTMLElement {
  const report = activityTimeline(rows, timeline, period, scale);
  const card = analyticsCard(`Hook activity by ${headings[scale].toLowerCase()}`);
  card.append(textNode('p', activityCoverage));
  if (!report.sessions) {
    card.append(textNode('p', 'No retained observations in this period.'));
    return card;
  }
  const number = (count: number) => format.number.format(count);
  card.append(textNode('p', `Sessions ${number(report.sessions)} · Turns ${number(report.turns)} · Active days ${report.activeDays} · ` +
    `Longest observed streak ${report.longestStreak} ${report.longestStreak === 1 ? 'day' : 'days'}`));
  const table = new DataTable();
  if (scale === 'session') {
    const date = calendar(timeline);
    card.append(table.responsive(['Session', 'Parent', 'Project', 'Last active', 'Turns'], report.groups.map(group => [
      group.label.slice(0, 12), group.parentKey?.slice(0, 12) ?? '—', group.project ?? 'Unattributed',
      date.format(group.lastActiveAt), number(group.turns),
    ])));
  } else {
    const byLabel = new Map(report.groups.map(group => [group.label, group]));
    const labels = scale === 'hour' ? Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0') + ':00') :
      scale === 'day' ? timeline.days(period).map(row => row.day) : [...byLabel.keys()];
    card.append(table.render([headings[scale], 'Active sessions', 'Observed turns'], labels.map(label => {
      const group = byLabel.get(label);
      return group ? [label, number(group.sessions), number(group.turns)] : [label, '—', '—'];
    })));
  }
  return card;
}

export function premiumTrends(series: readonly (readonly CopilotPremiumObservation[])[], timeline: AnalyticsTimeline,
  period: AnalyticsTimelinePeriod, format: UsageFormat): HTMLElement {
  const card = analyticsCard('Premium usage trends');
  const date = calendar(timeline);
  const table = new DataTable();
  card.append(textNode('p', 'Recorded observations only. Each credential has a separate series. Missing readings are shown as —.'));
  let shown = 0;
  for (const [index, observations] of series.entries()) {
    const rows = observations.filter(row => timeline.includes(Date.parse(row.observedAt), period))
      .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
    if (!rows.length) continue;
    shown++;
    card.append(textNode('h3', `Series ${index + 1}`), table.responsive(['Observed', 'Used', 'Allowance', 'Reset', 'Usage'],
      rows.map(row => {
        const meter = document.createElement('meter');
        meter.max = 100;
        meter.value = Math.min(row.usedPercent, 100);
        meter.setAttribute('aria-label', 'Premium quota used');
        const value = textNode('div', format.percent.format(row.usedPercent / 100));
        value.append(meter);
        const reset = Date.parse(row.resetsAt ?? '');
        return [date.format(Date.parse(row.observedAt)), row.used === null ? '—' : format.number.format(row.used),
          `${row.limit === null ? '—' : format.number.format(row.limit)} ${row.unit}`,
          Number.isFinite(reset) ? date.format(reset) : row.resetDate ?? '—', value];
      })));
  }
  if (!shown) card.append(textNode('p', 'No premium quota readings in this period.'));
  return card;
}

function calendar(timeline: AnalyticsTimeline): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(undefined, { timeZone: timeline.timeZone, dateStyle: 'medium', timeStyle: 'short' });
}
