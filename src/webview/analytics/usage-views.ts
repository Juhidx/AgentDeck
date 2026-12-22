import { computeLongestStreak, computePeak7dTokens } from '../../shared/analytics-milestones.js';
import { buildProviderInsights } from '../../shared/analytics-insights.js';
import { emptyUsageBucket, mergeUsageBucket } from '../../shared/analytics-buckets.js';
import type { ImplementedAnalyticsTab } from '../../shared/analytics-rpc.js';
import { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import type { AnalyticsCalendarDay, AnalyticsPreferences, ProviderAnalyticsSnapshot, UtcBucketAggregate } from '../../shared/analytics.js';
import { keyed } from '../patch.js';
import { hookActivity, premiumTrends } from './activity-view.js';
import { AnalyticsView } from './analytics-view.js';
import { BranchesView } from './branches-view.js';
import { CompareView } from './compare-view.js';
import { ExportView, type ExportAction } from './export-view.js';
import { InsightsView, type InsightsAction } from './insights-view.js';
import { MilestonesView, type MilestonesAction } from './milestones-view.js';
import { ProjectsView } from './projects-view.js';
import { SessionsView, type ClaudeSessionAction } from './sessions-view.js';
import { SettingsView, type SettingsAction } from './settings-view.js';
import type { Provider } from '../../shared/providers.js';
import { analyticsCard, DataTable, KpiStrip, StackedBarChart, textNode, usageMetrics, type UsageFormat,
  type UsageMetric } from './usage-components.js';
import { AnalyticsViewStore } from './view-store.js';

function formatModelEffort(entry: UtcBucketAggregate['byModel'][string]): string {
  if (entry.effort) return entry.effort;
  if (!entry.efforts) return '—';
  const items = Object.entries(entry.efforts)
    .filter(([, tokens]) => tokens > 0)
    .sort(([left, a], [right, b]) => b - a || left.localeCompare(right));
  if (!items.length) return '—';
  if (items.length === 1) return items[0]![0];
  const total = items.reduce((sum, [, tokens]) => sum + tokens, 0);
  return items.map(([label, tokens]) => {
    const pct = Math.round((tokens / total) * 100);
    return `${label} (${pct < 1 ? '<1%' : `${pct}%`})`;
  }).join(', ');
}

abstract class CalendarView extends AnalyticsView {
  override supports(snapshot: ProviderAnalyticsSnapshot): boolean {
    return snapshot.capabilities.tokens || Boolean(snapshot.hookSessions || snapshot.quotaHistory);
  }

  protected activity(snapshot: ProviderAnalyticsSnapshot, timeline: AnalyticsTimeline, format: UsageFormat,
    period: 'today' | '7d' | '30d' | 'all'): HTMLElement[] {
    if (snapshot.quotaHistory) return [premiumTrends(snapshot.quotaHistory.series, timeline, period, format)];
    return [hookActivity(snapshot.hookSessions ?? [], timeline, period,
      period === 'today' ? 'hour' : period === 'all' ? 'month' : 'day', format)];
  }

  protected readonly kpis = new KpiStrip();
  protected readonly chart = new StackedBarChart();
  protected readonly table = new DataTable();

  protected models(usage: UtcBucketAggregate, format: UsageFormat): HTMLElement {
    const card = analyticsCard('Models and reasoning effort');
    const rows = Object.entries(usage.byModel)
      .sort(([left, a], [right, b]) => b.tokens - a.tokens || left.localeCompare(right));
    if (!rows.length) {
      card.append(textNode('p', 'No model information in this period.'));
      return card;
    }
    card.append(this.table.render(['Model', 'Effort', 'Tokens'], rows.map(([model, entry]) =>
      [model, formatModelEffort(entry), format.number.format(entry.tokens)])));
    return card;
  }

  protected summarize(days: readonly { usage: UtcBucketAggregate }[]): UtcBucketAggregate {
    const usage = emptyUsageBucket();
    for (const day of days) mergeUsageBucket(usage, day.usage);
    return usage;
  }
}

class DrillDownChart {
  constructor(private readonly chart: StackedBarChart) {}

  render(timeline: AnalyticsTimeline, day: string, format: UsageFormat): HTMLElement {
    const detail = timeline.day(day);
    const title = `${day} · Hourly usage`;
    if (!detail.hours) {
      const card = analyticsCard(title);
      card.append(textNode('p', 'Hourly detail is unavailable because some usage was indexed in daily buckets.'));
      return card;
    }
    return this.chart.render(title, detail.hours.map(({ hour, usage }) => ({
      label: `${String(hour).padStart(2, '0')}:00`, usage, approximate: detail.approximate,
    })), format);
  }
}

class TodayView extends CalendarView {
  readonly label = 'Today';
  private readonly drillDown = new DrillDownChart(this.chart);

  render(timeline: AnalyticsTimeline, format: UsageFormat, _update: () => void, snapshot: ProviderAnalyticsSnapshot,
    preferences: AnalyticsPreferences): HTMLElement[] {
    if (!snapshot.capabilities.tokens) return this.activity(snapshot, timeline, format, 'today');
    const day = timeline.day(timeline.asOfDay);
    const cards = [this.kpis.render(day.usage, format), this.drillDown.render(timeline, day.day, format), this.models(day.usage, format)];
    if (snapshot.provider === 'claude' && day.usage.totalTokens) {
      const report = buildProviderInsights(snapshot, { preferences, timeZone: timeline.timeZone, period: 'today' });
      if (preferences.showInsights && report.claudeTodayAttribution?.length) cards.push(InsightsView.todayAttributionCard(report, format));
      if (report.claudeEfficiency) cards.push(InsightsView.claudeEfficiencyCard(report, format));
    }
    if (snapshot.provider === 'codex') {
      const quality = analyticsCard('Data quality');
      const flags = [!day.hours && 'Daily buckets only', day.approximate && 'Approximate timezone boundaries',
        day.usage.pricedTokens < day.usage.totalTokens && 'Incomplete pricing', !day.usage.totalTokens && 'No indexed tokens'];
      quality.append(textNode('p', flags.filter(Boolean).join(' · ') || 'Hourly data with complete pricing'));
      cards.push(quality);
    }
    return cards;
  }
}

class DailyUsageView extends CalendarView {
  constructor(private readonly count: 7 | 30) { super(); }

  get label(): string { return `${this.count} Days`; }
  private readonly drillDown = new DrillDownChart(this.chart);
  private day: string | undefined;
  private metric: UsageMetric = 'composition';

  override reset(): void {
    this.day = undefined;
  }

  render(timeline: AnalyticsTimeline, format: UsageFormat, update: () => void, snapshot: ProviderAnalyticsSnapshot): HTMLElement[] {
    if (!snapshot.capabilities.tokens) return this.activity(snapshot, timeline, format, this.count === 7 ? '7d' : '30d');
    const days = timeline.recentDays(this.count);
    const usage = this.summarize(days);
    const selected = days.find(day => day.day === this.day);
    const chart = this.chart.render(`${this.count}-day usage and cost`, days.map(day => ({
      ...day, label: day.day, selected: day === selected, select: () => { this.day = day.day; update(); },
    })), format, this.metric);
    chart.insertBefore(this.metricPicker(update), chart.children[1] ?? null);
    return [this.kpis.render(usage, format), chart, paired(this.models(usage, format),
      selected ? this.drillDown.render(timeline, selected.day, format) : undefined)];
  }

  private metricPicker(update: () => void): HTMLLabelElement {
    const label = textNode('label', 'Chart metric ');
    const select = document.createElement('select');
    select.dataset.focusId = 'usage-metric';
    for (const metric of usageMetrics) {
      const option = textNode('option', metric.label);
      option.value = metric.id;
      option.selected = metric.id === this.metric;
      select.append(option);
    }
    select.onchange = event => {
      const input = event.currentTarget;
      if (!(input instanceof HTMLSelectElement)) return;
      const metric = usageMetrics.find(entry => entry.id === input.value);
      if (!metric) return;
      this.metric = metric.id;
      update();
    };
    label.append(select);
    return label;
  }
}

class AllTimeView extends CalendarView {
  readonly label = 'All Time';
  private readonly drillDown = new DrillDownChart(this.chart);
  private month: string | undefined;
  private day: string | undefined;

  override reset(): void {
    this.month = undefined;
    this.day = undefined;
  }

  render(timeline: AnalyticsTimeline, format: UsageFormat, update: () => void, snapshot: ProviderAnalyticsSnapshot): HTMLElement[] {
    if (!snapshot.capabilities.tokens) return this.activity(snapshot, timeline, format, 'all');
    const months = timeline.months();
    const selected = months.find(month => month.month === this.month);
    const usage = this.summarize(months);
    const monthly = this.chart.render('Monthly usage', months.map(month => ({
      ...month, label: month.month, selected: month === selected, select: () => {
        this.month = month.month;
        this.day = undefined;
        update();
      },
    })), format);
    const daily = selected ? this.daily(timeline.month(selected.month), selected.month, format, update) : undefined;
    const hourly = selected && this.day ? this.drillDown.render(timeline, this.day, format) : undefined;
    const days = timeline.days('all');
    const active = days.filter(day => day.usage.totalTokens || day.usage.turns);
    const records = analyticsCard('Indexed activity');
    const streak = computeLongestStreak(active.map(day => day.day));
    const duration = (count: number) => count + (count === 1 ? ' day' : ' days');
    records.append(textNode('p', 'Active on ' + duration(active.length) + ' · Longest streak ' +
      duration(streak) + ' · Rolling 7-day peak ' +
      format.number.format(computePeak7dTokens(days)) + ' tokens'));
    return [this.kpis.render(usage, format), records, monthly, ...(daily ? [daily] : []),
      paired(this.models(usage, format), hourly)];
  }

  private daily(days: readonly AnalyticsCalendarDay[], month: string, format: UsageFormat, update: () => void): HTMLElement {
    return this.chart.render(`${month} · Daily usage`, days.map(day => ({
      ...day, label: day.day, selected: day.day === this.day, select: () => {
        this.day = day.day;
        update();
      },
    })), format);
  }
}

function paired(models: HTMLElement, detail?: HTMLElement): HTMLElement {
  const pair = document.createElement('div');
  pair.className = 'analytics-pair';
  pair.append(models);
  if (detail) pair.append(detail);
  return pair;
}

export interface AnalyticsViewRegistryOptions {
  store: AnalyticsViewStore;
  sendSessionAction: (request: ClaudeSessionAction) => void;
  setProjectGrouping: (grouping: AnalyticsPreferences['projectGrouping']) => void;
  sendSettingsAction: (request: SettingsAction) => void;
  sendInsightsAction?: (request: InsightsAction) => void;
  sendExportAction?: (request: ExportAction) => void;
  sendMilestonesAction?: (request: MilestonesAction) => void;
  openProvider?: (provider: Provider) => void;
  openExport?: () => void;
  exportProject?: (projectKey: string) => void;
  syncProjectLedger?: (projectKey: string) => void;
}

export class AnalyticsViewRegistry {
  readonly store: AnalyticsViewStore;
  readonly compare: CompareView;
  private readonly views: Record<ImplementedAnalyticsTab, AnalyticsView>;

  constructor(options: AnalyticsViewRegistryOptions) {
    const noop = () => undefined;
    this.store = options.store;
    this.compare = new CompareView(
      options.openProvider ?? noop,
      options.openExport ?? noop,
      options.exportProject ?? noop,
      undefined,
      options.syncProjectLedger ?? noop,
    );
    const exportsView = new ExportView(options.sendExportAction ?? noop, this.store);
    this.views = {
      today: new TodayView(),
      '7d': new DailyUsageView(7),
      '30d': new DailyUsageView(30),
      allTime: new AllTimeView(),
      sessions: new SessionsView(options.sendSessionAction, this.store),
      projects: new ProjectsView(options.setProjectGrouping),
      insights: new InsightsView(options.sendInsightsAction ?? noop, this.store),
      branches: new BranchesView(),
      export: exportsView,
      milestones: new MilestonesView(options.sendMilestonesAction ?? noop, this.store),
      settings: new SettingsView(options.sendSettingsAction, this.store, update => exportsView.portableBackupCard(update)),
    };
  }

  get(tab: ImplementedAnalyticsTab): AnalyticsView {
    return this.views[tab];
  }

  reset(): void {
    this.store.resetProviderScope();
    for (const view of Object.values(this.views)) view.reset();
  }
}

export function providerOverview(snapshot: ProviderAnalyticsSnapshot, timeZone: string, format: UsageFormat): HTMLElement {
  const card = keyed(analyticsCard(snapshot.quotaHistory ? 'Premium request observations' : 'Observed hook activity'), 'overview');
  if (snapshot.quotaHistory) {
    const calendar = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short',
      timeZone: timeZone === 'local' ? undefined : timeZone });
    const table = new DataTable();
    for (const [index, series] of snapshot.quotaHistory.series.entries()) {
      if (!series.length) continue;
      const group = document.createElement('details');
      group.append(textNode('summary', `Series ${index + 1} · ${format.number.format(series.length)} observations`),
        table.render(['Observed', 'Premium used'], [...series].reverse().map(observation => [
          calendar.format(Date.parse(observation.observedAt)), format.percent.format(observation.usedPercent / 100),
        ])));
      card.append(group);
    }
    if (card.childElementCount === 1) card.append(textNode('p', 'No recorded premium request observations.'));
  } else if (snapshot.activity) {
    card.append(textNode('p', `${format.number.format(snapshot.activity.sessions)} sessions across retained hook events`));
    if (snapshot.activity.turns !== undefined) {
      card.append(textNode('p', `${format.number.format(snapshot.activity.turns)} observed turns`));
    }
  } else {
    card.append(textNode('p', 'No indexed usage is available.'));
  }
  return card;
}
