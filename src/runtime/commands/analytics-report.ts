import { activityCoverage, activityTimeline } from '../../shared/activity-timeline';
import type {
  AnalyticsCalendarDay, AnalyticsPreferences, AnalyticsTimelinePeriod, ProviderAnalyticsSnapshot, UtcBucketAggregate,
  WeeklyEquivalentValue,
} from '../../shared/analytics';
import type { Provider } from '../../shared/providers';
import { DEFAULT_PROVIDER_ORDER, PROVIDER_CATALOG } from '../../shared/providers';
import { emptyUsageBucket, mergeUsageBucket } from '../../shared/analytics-buckets';
import { mapConcurrent } from '../concurrency';
import { UsageAnalyticsCoordinator } from '../analytics/coordinator';
import { createImportedUsageOverlay } from '../analytics/imported-overlay';
import { UsageInsightEngine } from '../analytics/insights';
import { formatAnalyticsCost } from '../analytics/pricing-rates';
import { createUsageAnalyticsRegistry } from '../analytics/registry';
import { AnalyticsTimeline } from '../../shared/analytics-timeline';

export interface AnalyticsReportScope {
  provider: Provider | 'all';
  period: AnalyticsTimelinePeriod;
  timeZone: string;
  currency: AnalyticsPreferences['displayCurrency'];
  costDecimals: AnalyticsPreferences['costDecimals'];
  weeklyValue: boolean;
  preferences?: AnalyticsPreferences;
}

interface ProviderReport {
  readonly columns?: readonly string[];
  readonly rows?: readonly (readonly string[])[];
  readonly notes?: readonly string[];
  readonly data: object;
}

export type AnalyticsReportKind = 'summary' | 'daily' | 'monthly' | 'sessions' | 'projects' | 'compare' | 'insights';

export function selectedProviders(provider: AnalyticsReportScope['provider']): readonly Provider[] {
  return provider === 'all' ? DEFAULT_PROVIDER_ORDER : [provider];
}

export { mapConcurrent };

export class AnalyticsReports {
  constructor(
    private readonly createAnalytics = () => new UsageAnalyticsCoordinator(
      createUsageAnalyticsRegistry(),
      undefined,
      createImportedUsageOverlay(),
    ),
    private readonly clock = Date.now,
  ) {}

  async run(kind: AnalyticsReportKind, scope: AnalyticsReportScope) {
    const now = this.clock();
    const timeZone = new Intl.DateTimeFormat('en', {
      timeZone: scope.timeZone === 'local' ? undefined : scope.timeZone,
    }).resolvedOptions().timeZone;
    const analytics = this.createAnalytics();
    let providers: { provider: Provider; report: ProviderReport; weekly: WeeklyEquivalentValue | undefined }[] = [];
    try {
      const results = await mapConcurrent(selectedProviders(scope.provider), 3, async provider => {
        const snapshot = await analytics.refresh(provider);
        if (!snapshot) return undefined;
        const timeline = new AnalyticsTimeline(snapshot.buckets ?? {}, { timeZone, now });
        const report = new ProviderAnalyticsReport(snapshot, timeline, scope, now);
        const weekly = scope.period === 'all' && scope.weeklyValue && (kind === 'summary' || kind === 'compare')
          ? await analytics.weeklyValue(provider) : undefined;
        return { provider, report: report.build(kind), weekly };
      });
      providers = results.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
    } finally {
      analytics.dispose();
    }

    return {
      data: { period: scope.period, timeZone, currency: scope.currency, providers: providers.map(({ provider, report, weekly }) =>
        ({ provider, ...report.data, ...(weekly && { weeklyValue: weekly }) })) },
      text: () => providers.map(({ provider, report, weekly }) => {
        const lines: string[] = [PROVIDER_CATALOG[provider].name];
        if (report.columns && report.rows?.length) lines.push(analyticsTable(report.columns, report.rows));
        if (report.notes) lines.push(...report.notes);
        if (weekly?.status === 'available' && weekly.periods.length) {
          lines.push('Weekly observed API-equivalent spend',
            analyticsTable(['Week starting (UTC)', 'Pool', 'Observed estimate', 'Coverage'], weekly.periods.map(period => [
              period.startsAt, period.pool ?? '—',
              displayCost(period.usedCost.usd, period.usedCost.pricedTokens, period.usedCost.totalTokens, scope),
              coverage(period.usedCost.pricedTokens, period.usedCost.totalTokens),
            ])));
          if (weekly.periods.some(period => period.boundaryApproximate)) {
            lines.push('Some usage buckets span a reset boundary. Their weekly assignment is approximate.');
          }
        }
        return lines.join('\n');
      }).join('\n\n'),
    };
  }
}

class ProviderAnalyticsReport {
  constructor(private readonly snapshot: ProviderAnalyticsSnapshot,
    private readonly timeline: AnalyticsTimeline,
    private readonly scope: AnalyticsReportScope,
    private readonly now = Date.now()) {}

  build(kind: AnalyticsReportKind): ProviderReport {
    if (this.snapshot.hookSessions && kind !== 'insights') {
      const scale = kind === 'projects' ? 'project' : kind === 'sessions' ? 'session' : kind === 'monthly' ? 'month' : 'day';
      const report = activityTimeline(this.snapshot.hookSessions, this.timeline, this.scope.period, scale);
      return {
        data: { activity: { sessions: report.sessions, turns: report.turns }, capabilities: this.snapshot.capabilities,
          activeDays: report.activeDays, longestStreak: report.longestStreak, scale, groups: report.groups, coverage: activityCoverage },
        columns: [scale, 'Active sessions', 'Observed turns'],
        rows: report.groups.map(group => [group.label, String(group.sessions), String(group.turns)]),
        notes: [activityCoverage],
      };
    }
    if (kind === 'insights') return this.insights();
    if (kind === 'sessions') return this.sessions();
    if (!this.snapshot.buckets) return this.activity(kind);
    if (kind === 'monthly') return this.calendar('month',
      this.timeline.months(this.scope.period).map(month => [month.month, month.usage, month.approximate]));
    const days = this.timeline.days(this.scope.period);
    if (kind === 'daily') return this.calendar('day', days.map(day => [day.day, day.usage, day.approximate]));
    const usage = sumDays(days);
    if (kind === 'projects') return this.projects(usage);
    const approximate = days.some(day => day.approximate);
    const observedSessions = this.selectedSessions()?.length;
    return {
      data: { usage, capabilities: this.snapshot.capabilities, approximate, observedSessions, ...this.cost(usage) },
      columns: ['Sessions active', 'Turns', 'Tokens', 'API-equivalent estimate', 'Coverage'],
      rows: [[String(observedSessions ?? '—'), String(usage.turns), String(usage.totalTokens), ...this.metrics(usage)]],
      ...(approximate && { notes: ['Some usage buckets span a local calendar boundary.'] }),
    };
  }

  private calendar(unit: 'day' | 'month', rows: readonly (readonly [string, UtcBucketAggregate, boolean])[]): ProviderReport {
    return {
      data: { [unit === 'day' ? 'days' : 'months']: rows.map(([period, usage, approximate]) =>
        ({ [unit]: period, usage, approximate, ...this.cost(usage) })) },
      columns: [unit === 'day' ? 'Day' : 'Month', 'Turns', 'Tokens', 'API-equivalent estimate', 'Coverage'],
      rows: rows.map(([period, usage, approximate]) => [approximate ? `≈${period}` : period, String(usage.turns),
        String(usage.totalTokens), ...this.metrics(usage)]),
      ...(!rows.length && { notes: ['No indexed usage in this period.'] }),
    };
  }

  private selectedSessions() {
    return this.snapshot.sessionRows?.filter(row => this.timeline.includes(Date.parse(row.lastActiveAt), this.scope.period));
  }

  private sessions(): ProviderReport {
    const sessions = this.selectedSessions();
    if (!sessions) return this.activity('sessions');
    return {
      data: { sessions: sessions.map(session => ({ ...session, ...this.cost(session.usage) })), sessionUsageScope: 'whole-session' },
      columns: ['Session', 'Role', 'Last active (UTC)', 'Tokens', 'API-equivalent estimate', 'Coverage'],
      rows: sessions.map(session => [session.sessionKey, session.role, session.lastActiveAt, String(session.usage.totalTokens),
        ...this.metrics(session.usage)]),
      notes: [sessions.length ? 'Sessions are selected by last activity. Each row shows whole-session usage.' : 'No sessions in this period.'],
    };
  }

  private projects(usage: UtcBucketAggregate): ProviderReport {
    if (!this.snapshot.capabilities.projects) return this.activity('projects');
    const projects = Object.entries(usage.byProjectHandle ?? {}).sort((left, right) =>
      right[1].tokens - left[1].tokens || left[1].label.localeCompare(right[1].label));
    return {
      data: { projects: projects.map(([handle, project]) => ({
        handle, ...project, displayCost: displayCost(project.costUsd, project.pricedTokens ?? 0, project.tokens, this.scope),
      })) },
      columns: ['Project', 'Tokens', 'API-equivalent estimate', 'Coverage'],
      rows: projects.map(([, project]) => [project.label, String(project.tokens),
        displayCost(project.costUsd, project.pricedTokens ?? 0, project.tokens, this.scope),
        coverage(project.pricedTokens ?? 0, project.tokens)]),
      ...(!projects.length && { notes: ['No project usage in this period.'] }),
    };
  }

  private insights(): ProviderReport {
    if (!this.snapshot.capabilities.tokens) return this.activity('insights');
    const report = new UsageInsightEngine(() => this.now).analyze(this.snapshot, {
      period: this.scope.period,
      timeZone: this.scope.timeZone,
      ...(this.scope.preferences && { preferences: this.scope.preferences }),
    });
    const notes: string[] = [];
    if (report.claudeEfficiency) {
      const eff = report.claudeEfficiency;
      notes.push(`Efficiency: ${formatAnalyticsCost(eff.costPerMessageUsd, this.scope.currency, this.scope.costDecimals)}/msg · ${eff.tokensPerMessage} tok/msg · ${eff.cacheHitRatio}% cache hit`);
    }
    if (!report.rules.length) notes.push('No deterministic insight rules triggered in this period.');
    return {
      data: { insights: report },
      columns: ['Rule', 'Category', 'Severity', 'Summary'],
      rows: report.rules.map(rule => [rule.rule, rule.category, rule.severity, rule.summary]),
      ...(notes.length > 0 && { notes }),
    };
  }

  private activity(kind: AnalyticsReportKind): ProviderReport {
    const { capabilities, activity, quotaHistory } = this.snapshot;
    const activityCommand = kind === 'summary' || kind === 'compare' || kind === 'sessions';
    const observed = activityCommand && this.scope.period === 'all' ? activity : undefined;
    const history = quotaHistory && (kind === 'summary' || kind === 'compare') ? {
      kind: quotaHistory.kind,
      series: quotaHistory.series.map(series =>
        series.filter(row => this.timeline.includes(Date.parse(row.observedAt), this.scope.period))).filter(series => series.length),
    } : undefined;
    const quotaCount = history?.series.reduce((total, series) => total + series.length, 0) ?? 0;
    const notes = observed ? [`Observed sessions ${observed.sessions}`, ...(observed.turns === undefined
      ? [] : [`Observed turns ${observed.turns}`])] : [];
    if (quotaCount) notes.push(`Premium quota observations ${quotaCount} across ${history?.series.length} separate series`);
    if (!notes.length) notes.push(activityCommand && activity
      ? 'Observed activity totals are available for the all period.'
      : 'This provider does not supply data for this report.');
    return {
      data: { capabilities, ...(observed && { activity: observed }),
        ...(history && { quotaHistory: history }), ...(!observed && !quotaCount && { status: 'unavailable' }) },
      notes,
    };
  }

  private cost(usage: UtcBucketAggregate) {
    return {
      displayCost: displayCost(usage.costUsd, usage.pricedTokens, usage.totalTokens, this.scope),
      pricingCoverage: usage.totalTokens ? usage.pricedTokens / usage.totalTokens : 0,
    };
  }

  private metrics(usage: UtcBucketAggregate): string[] {
    return [this.cost(usage).displayCost, coverage(usage.pricedTokens, usage.totalTokens)];
  }
}

function sumDays(days: readonly AnalyticsCalendarDay[]): UtcBucketAggregate {
  const usage = emptyUsageBucket();
  for (const day of days) mergeUsageBucket(usage, day.usage);
  return usage;
}

function displayCost(usd: number, pricedTokens: number, totalTokens: number, scope: AnalyticsReportScope): string {
  if (totalTokens && !pricedTokens) return 'Unpriced';
  return formatAnalyticsCost(usd, scope.currency, scope.costDecimals);
}

function coverage(pricedTokens: number, totalTokens: number): string {
  return totalTokens ? `${(pricedTokens / totalTokens * 100).toFixed(1)}%` : '—';
}

export function analyticsTable(columns: readonly string[], rows: readonly (readonly string[])[]): string {
  if (!rows.length) return '';
  const widths = [...columns.map(column => column.length)];
  for (const row of rows) {
    for (const [index, cell] of row.entries()) widths[index] = Math.max(widths[index] ?? 0, cell.length);
  }
  return [columns, ...rows].map(row => row.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ').trimEnd()).join('\n');
}
