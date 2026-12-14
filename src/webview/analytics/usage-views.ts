import { emptyUsageBucket, mergeUsageBucket } from '../../shared/analytics-buckets.js';
import type { ImplementedAnalyticsTab } from '../../shared/analytics-rpc.js';
import { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import type { AnalyticsCalendarDay, AnalyticsPreferences, ProviderAnalyticsSnapshot, UtcBucketAggregate } from '../../shared/analytics.js';
import { keyed } from '../patch.js';
import { AnalyticsView } from './analytics-view.js';
import { BranchesView } from './branches-view.js';
import { ExportView, type ExportAction, type ExportPreviewState } from './export-view.js';
import { InsightsView, type AdvicePreviewState, type AdviceResultState, type InsightsAction } from './insights-view.js';
import { MilestonesView, type MilestonesAction } from './milestones-view.js';
import { ProjectsView } from './projects-view.js';
import { SessionsView, type ClaudeSessionAction } from './sessions-view.js';
import { SettingsView, type SettingsAction } from './settings-view.js';
import type { AdviceFeedbackSummary } from '../../shared/analytics-insights.js';
import { analyticsCard, DataTable, KpiStrip, StackedBarChart, textNode, usageMetrics, type UsageFormat,
  type UsageMetric } from './usage-components.js';

abstract class CalendarView extends AnalyticsView {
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
      [model, entry.effort ?? '—', format.number.format(entry.tokens)])));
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

  render(timeline: AnalyticsTimeline, format: UsageFormat): HTMLElement[] {
    const day = timeline.day(timeline.asOfDay);
    return [this.kpis.render(day.usage, format), this.drillDown.render(timeline, day.day, format), this.models(day.usage, format)];
  }
}

class ThirtyDaysView extends CalendarView {
  readonly label = '30 Days';
  private readonly drillDown = new DrillDownChart(this.chart);
  private day: string | undefined;
  private metric: UsageMetric = 'composition';

  override reset(): void {
    this.day = undefined;
  }

  render(timeline: AnalyticsTimeline, format: UsageFormat, update: () => void): HTMLElement[] {
    const days = timeline.recentDays(30);
    const usage = this.summarize(days);
    const selected = days.find(day => day.day === this.day);
    const chart = this.chart.render('30-day usage and cost', days.map(day => ({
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

  render(timeline: AnalyticsTimeline, format: UsageFormat, update: () => void): HTMLElement[] {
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
    return [this.kpis.render(usage, format), monthly, ...(daily ? [daily] : []),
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

export class AnalyticsViewRegistry {
  private readonly views: Record<ImplementedAnalyticsTab, AnalyticsView>;
  private readonly insightsView: InsightsView;
  private readonly exportView: ExportView;
  private readonly milestonesView: MilestonesView;
  private readonly settingsView: SettingsView;

  constructor(sendSessionAction: (request: ClaudeSessionAction) => void,
    setProjectGrouping: (grouping: AnalyticsPreferences['projectGrouping']) => void,
    sendSettingsAction: (request: SettingsAction) => void,
    sendInsightsAction: (request: InsightsAction) => void = () => undefined,
    sendExportAction: (request: ExportAction) => void = () => undefined,
    sendMilestonesAction: (request: MilestonesAction) => void = () => undefined) {
    this.insightsView = new InsightsView(sendInsightsAction);
    this.exportView = new ExportView(sendExportAction);
    this.milestonesView = new MilestonesView(sendMilestonesAction);
    this.settingsView = new SettingsView(sendSettingsAction);
    this.views = {
      today: new TodayView(), '30d': new ThirtyDaysView(), allTime: new AllTimeView(),
      sessions: new SessionsView(sendSessionAction), projects: new ProjectsView(setProjectGrouping),
      insights: this.insightsView, branches: new BranchesView(),
      export: this.exportView, milestones: this.milestonesView, settings: this.settingsView,
    };
  }

  setInventory(entries: readonly import('../../shared/analytics.js').LocalDataInventoryEntry[]): void {
    this.settingsView.setInventory(entries);
  }

  setAdviceState(hasApiKey: boolean, feedback: AdviceFeedbackSummary): void {
    this.insightsView.setAdviceState(hasApiKey, feedback);
  }

  setAdvicePreview(preview: AdvicePreviewState): void {
    this.insightsView.setAdvicePreview(preview);
  }

  setAdviceResult(result: AdviceResultState): void {
    this.insightsView.setAdviceResult(result);
  }

  setExportPreview(preview: ExportPreviewState): void {
    this.exportView.setPreview(preview);
  }

  setImportPreview(preview: import('../../shared/analytics-portable.js').ReconciliationPreview): void {
    this.exportView.setImportPreview(preview);
  }

  get(tab: ImplementedAnalyticsTab): AnalyticsView {
    return this.views[tab];
  }

  reset(): void {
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
