import { buildProviderInsights, type AdviceFeedbackSummary, type ProviderInsightsReport,
  type UsageInsightCard } from '../../shared/analytics-insights.js';
import type { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import type { AnalyticsPreferences, ClaudeContentAttribution, ProviderAnalyticsSnapshot } from '../../shared/analytics.js';
import { keyed } from '../patch.js';
import { AnalyticsView } from './analytics-view.js';
import {
  ByokAdvicePanel,
  type AdvicePreviewState,
  type AdviceResultState,
  type ByokAdviceAction,
} from './byok-advice-panel.js';
import { analyticsCard, DataTable, textNode, type UsageFormat } from './usage-components.js';
import { AnalyticsViewStore } from './view-store.js';

export type InsightsAction = ByokAdviceAction | { type: 'analytics:showTurnSnippet'; sessionKey: string; turnKey: string };
export type { AdvicePreviewState, AdviceResultState };

const contentLegend: readonly { key: keyof ClaudeContentAttribution['categories']; label: string; tone: string }[] = [
  { key: 'toolResults', label: 'Tool Results', tone: 'content-tool-results' },
  { key: 'prompts', label: 'User Prompts', tone: 'content-prompts' },
  { key: 'assistantText', label: 'Assistant Text', tone: 'content-assistant' },
  { key: 'thinking', label: 'Thinking', tone: 'content-thinking' },
  { key: 'toolCalls', label: 'Tool Calls', tone: 'content-tool-calls' },
  { key: 'skills', label: 'Skills', tone: 'content-skills' },
  { key: 'frameworkOverhead', label: 'Framework Overhead', tone: 'content-overhead' },
];

export class InsightsView extends AnalyticsView {
  readonly label = 'Insights';
  private readonly table = new DataTable();
  private readonly advicePanel: ByokAdvicePanel;
  private copiedRuleId: string | undefined;
  private cachedReport: {
    timeline: AnalyticsTimeline;
    snapshot: ProviderAnalyticsSnapshot;
    timeZone: string;
    preferences: AnalyticsPreferences;
    report: ProviderInsightsReport;
  } | undefined;

  constructor(
    private readonly send: (action: InsightsAction) => void,
    store = new AnalyticsViewStore(),
  ) {
    super();
    this.advicePanel = new ByokAdvicePanel(send, store);
  }

  override supports(snapshot: ProviderAnalyticsSnapshot): boolean {
    return snapshot.capabilities.tokens;
  }

  override reset(): void {
    this.advicePanel.reset();
    this.copiedRuleId = undefined;
    this.cachedReport = undefined;
  }

  setAdviceState(hasApiKey: boolean, feedback: AdviceFeedbackSummary): void {
    this.advicePanel.setState(hasApiKey, feedback);
  }

  setAdvicePreview(preview: AdvicePreviewState): void {
    this.advicePanel.setPreview(preview);
  }

  setAdviceResult(result: AdviceResultState): void {
    this.advicePanel.setResult(result);
  }

  render(timeline: AnalyticsTimeline, format: UsageFormat, update: () => void,
    snapshot: ProviderAnalyticsSnapshot, preferences: AnalyticsPreferences): HTMLElement[] {
    if (!this.cachedReport ||
        this.cachedReport.timeline !== timeline ||
        this.cachedReport.snapshot !== snapshot ||
        this.cachedReport.timeZone !== timeline.timeZone ||
        this.cachedReport.preferences !== preferences) {
      this.cachedReport = {
        timeline,
        snapshot,
        timeZone: timeline.timeZone,
        preferences,
        report: buildProviderInsights(snapshot, {
          period: '30d',
          timeZone: timeline.timeZone,
          preferences,
        }),
      };
    }
    const { report } = this.cachedReport;

    const split = keyed(document.createElement('div'), 'insights-split');
    split.className = 'insights-split';

    const localColumn = keyed(document.createElement('div'), 'insights-local');
    localColumn.className = 'insights-local';
    localColumn.append(...this.renderLocalColumn(report, snapshot, preferences, format, update));

    const adviceColumn = keyed(document.createElement('div'), 'insights-advice');
    adviceColumn.className = 'insights-advice';
    adviceColumn.append(this.advicePanel.render(snapshot.provider, preferences, update));

    split.append(localColumn, adviceColumn);
    return [split];
  }

  private renderLocalColumn(
    report: ProviderInsightsReport,
    snapshot: ProviderAnalyticsSnapshot,
    preferences: AnalyticsPreferences,
    format: UsageFormat,
    update: () => void,
  ): HTMLElement[] {
    const sections: HTMLElement[] = [];

    if (snapshot.provider === 'claude') {
      sections.push(this.contentAttributionCard(report.contentAttribution, preferences, format));
      if (report.claudeEfficiency) sections.push(InsightsView.claudeEfficiencyCard(report, format));
      if (report.claudeTodayAttribution?.length) sections.push(InsightsView.todayAttributionCard(report, format));
    }

    if (snapshot.provider === 'antigravity' && report.antigravitySummary) {
      sections.push(this.antigravityCard(report, format));
    }

    sections.push(this.rulesCard(report, update));

    if (snapshot.provider === 'claude' && preferences.showCostliestTurns) {
      sections.push(this.costliestTurnsCard(report, format));
    }

    if (report.diagnostics) {
      sections.push(this.diagnosticsCard(report, format));
    }

    return sections;
  }

  private contentAttributionCard(
    content: ClaudeContentAttribution | undefined,
    preferences: AnalyticsPreferences,
    format: UsageFormat,
  ): HTMLElement {
    const title = content?.calibrated ? 'Content Token Breakdown (Calibrated)' : 'Content Token Breakdown';
    const card = keyed(analyticsCard(title), 'insights-content');
    const note = textNode('p', 'Deterministic local numeric breakdown — zero prompt text persisted or uploaded.');
    note.className = 'insights-note';
    card.append(note);

    if (!preferences.enableContentAnalysis) {
      const btn = textNode('button', 'Enable Claude content analysis');
      btn.type = 'button';
      btn.className = 'insights-btn';
      btn.dataset.focusId = 'insights-enable-content';
      btn.onclick = () => this.send({ type: 'analytics:patchPreferences', patch: { enableContentAnalysis: true } });
      card.append(textNode('p', 'Content analysis is currently off in shared preferences.'), btn);
      return card;
    }

    if (!content || content.totalTokens <= 0) {
      card.append(textNode('p', 'No attributed content tokens indexed yet.'));
      return card;
    }

    const bar = document.createElement('div');
    bar.className = 'content-bar';
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', `Content token breakdown across ${format.number.format(content.totalTokens)} tokens`);
    const legend = document.createElement('ul');
    legend.className = 'content-legend';

    for (const item of contentLegend) {
      const tokens = content.categories[item.key];
      if (tokens <= 0) continue;
      const ratio = tokens / content.totalTokens;
      const segment = document.createElement('span');
      segment.className = item.tone;
      segment.style.flexGrow = String(Math.max(tokens, 1));
      segment.title = `${item.label}: ${format.number.format(tokens)} (${format.percent.format(ratio)})`;
      bar.append(segment);

      const entry = textNode('li', `${item.label} ${format.percent.format(ratio)}`);
      entry.className = item.tone;
      legend.append(entry);
    }

    card.append(bar, legend);
    return card;
  }

  static claudeEfficiencyCard(report: ProviderInsightsReport, format: UsageFormat): HTMLElement {
    const eff = report.claudeEfficiency!;
    const card = keyed(analyticsCard('Efficiency & Cache Warmth'), 'insights-efficiency');
    const chips = document.createElement('div');
    chips.className = 'insight-chips';
    chips.append(
      chip(`Cost/msg: ${format.amount(eff.costPerMessageUsd)}`),
      chip(`Tokens/msg: ${format.number.format(eff.tokensPerMessage)}`),
      chip(`Realized Cache Savings: ${format.amount(eff.realizedCacheSavingsUsd)}`),
      chip(`Cache Hit: ${eff.cacheHitRatio}%`),
      ...(eff.empiricalCacheWarmthMinutes !== null ? [chip(`Empirical Warmth: ~${eff.empiricalCacheWarmthMinutes}m TTL`)] : []),
    );
    card.append(chips);
    return card;
  }

  static todayAttributionCard(report: ProviderInsightsReport, format: UsageFormat): HTMLElement {
    const card = keyed(analyticsCard("Today's Usage Attribution (≥5%)"), 'insights-today-attr');
    const chips = document.createElement('div');
    chips.className = 'insight-chips';
    for (const item of report.claudeTodayAttribution ?? []) {
      chips.append(chip(`${item.label}: ${item.sharePercent}% (${format.number.format(item.tokens)})`));
    }
    card.append(chips);
    return card;
  }

  private antigravityCard(report: ProviderInsightsReport, format: UsageFormat): HTMLElement {
    const ag = report.antigravitySummary!;
    const card = keyed(analyticsCard('Antigravity Efficiency Summary'), 'insights-ag-summary');
    const chips = document.createElement('div');
    chips.className = 'insight-chips';
    chips.append(
      chip(`Sessions: ${format.number.format(ag.sessions)}`),
      chip(`Turns: ${format.number.format(ag.turns)}`),
      chip(`Cache Hit: ${ag.cacheHitRatio}%`),
    );
    card.append(chips);
    if (ag.byEffort.length) {
      card.append(this.table.render(
        ['Effort tier', 'Turns', 'Tokens', 'Share'],
        ag.byEffort.map(row => [row.effort, format.number.format(row.turns), format.number.format(row.tokens), `${row.sharePercent}%`]),
      ));
    }
    return card;
  }

  private rulesCard(report: ProviderInsightsReport, update: () => void): HTMLElement {
    const heading = report.provider === 'codex'
      ? 'Deterministic Structural Rules — Zero Prompt Upload'
      : 'Deterministic Local Insights — Zero Prompt Upload';
    const card = keyed(analyticsCard(heading), 'insights-rules');
    const visibleRules = report.rules.filter(rule => !this.advicePanel.snoozedIds.includes(rule.id));
    if (!visibleRules.length) {
      card.append(textNode('p', 'No optimization rules triggered for the current 30-day window.'));
      return card;
    }
    const grid = document.createElement('div');
    grid.className = 'insights-rules-grid';
    for (const rule of visibleRules) {
      grid.append(this.ruleItem(rule, update));
    }
    card.append(grid);
    return card;
  }

  private ruleItem(rule: UsageInsightCard, update: () => void): HTMLElement {
    const box = keyed(document.createElement('article'), `rule-${rule.id}`);
    box.className = `insight-rule insight-rule--${rule.severity}`;
    const header = document.createElement('div');
    header.className = 'insight-rule-head';
    header.append(textNode('h3', rule.title), badge(rule.category));
    box.append(header, textNode('p', rule.summary));

    const pills = document.createElement('div');
    pills.className = 'insight-chips';
    for (const [key, value] of Object.entries(rule.evidence)) {
      pills.append(chip(`${key}: ${String(value)}`));
    }
    box.append(pills);

    if (rule.constraintPrompt) {
      const actions = document.createElement('div');
      actions.className = 'insight-rule-actions';
      const copy = textNode('button', this.copiedRuleId === rule.id ? 'Copied constraint' : 'Copy Constraint');
      copy.type = 'button';
      copy.className = 'insights-btn';
      copy.dataset.focusId = `copy-${rule.id}`;
      copy.onclick = () => {
        void navigator.clipboard?.writeText(rule.constraintPrompt ?? '').catch(() => undefined);
        this.copiedRuleId = rule.id;
        update();
      };
      actions.append(copy);
      box.append(actions);
    }
    return box;
  }

  private costliestTurnsCard(report: ProviderInsightsReport, format: UsageFormat): HTMLElement {
    const card = keyed(analyticsCard('Costliest Claude turns'), 'insights-costliest');
    const rows = report.claudeCostliestTurns ?? [];
    card.append(textNode('p', 'Last 30 days. Only turns with a recorded user prompt boundary are ranked.'));
    if (!rows.length) {
      card.append(textNode('p', 'No eligible turns in this period.'));
      return card;
    }
    const date = new Intl.DateTimeFormat(undefined, { timeZone: report.timeZone === 'local' ? undefined : report.timeZone,
      dateStyle: 'medium', timeStyle: 'short' });
    card.append(this.table.responsive(['Started', 'Model', 'Tokens', 'Coverage', 'Estimate', 'Driver', 'Local prompt'],
      rows.map(row => {
        const button = textNode('button', 'Show excerpt');
        button.type = 'button';
        button.className = 'insights-btn';
        button.dataset.focusId = 'turn-' + row.sessionKey + '-' + row.turnKey;
        button.onclick = () => this.send({ type: 'analytics:showTurnSnippet', sessionKey: row.sessionKey, turnKey: row.turnKey });
        return [date.format(Date.parse(row.observedAt)), row.model, format.number.format(row.tokens),
          format.percent.format(row.pricedTokens / row.tokens),
          format.cost({ costUsd: row.costUsd, totalTokens: row.tokens, pricedTokens: row.pricedTokens }), row.driver, button];
      })));
    return card;
  }

  private diagnosticsCard(report: ProviderInsightsReport, format: UsageFormat): HTMLElement {
    const diag = report.diagnostics!;
    const card = keyed(analyticsCard('Usage Diagnostics'), 'insights-diagnostics');
    const chips = document.createElement('div');
    chips.className = 'insight-chips';
    chips.append(
      chip(`Active hours today: ${diag.activeHours}`),
      chip(`Elapsed output/hr: ${diag.elapsedHourOutputTokensPerHour !== null
        ? format.number.format(diag.elapsedHourOutputTokensPerHour) : '—'}`),
    );
    card.append(chips);
    if (diag.closedDayDeltas.length) {
      card.append(this.table.render(
        ['Model', 'Latest closed day', 'Previous day', 'Delta'],
        diag.closedDayDeltas.map(row => [
          row.model,
          `${row.latestDay}: ${format.number.format(row.latestTokens)}`,
          `${row.previousDay}: ${format.number.format(row.previousTokens)}`,
          row.deltaPercent === null ? 'new' : `${row.deltaPercent > 0 ? '+' : ''}${row.deltaPercent}%`,
        ]),
      ));
    }
    return card;
  }
}

function chip(text: string): HTMLElement {
  const el = textNode('span', text);
  el.className = 'insight-chip';
  return el;
}

function badge(text: string): HTMLElement {
  const el = textNode('span', text);
  el.className = 'session-badge';
  return el;
}
