import { buildProviderInsights, type AdviceFeedbackSummary, type AdviceFeedbackVerdict, type ProviderInsightsReport,
  type UsageInsightCard } from '../../shared/analytics-insights.js';
import type { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import type { AdviceRecommendation, AnalyticsPreferences, AnalyticsPreferencesPatch, ClaudeContentAttribution,
  ProviderAnalyticsSnapshot } from '../../shared/analytics.js';
import type { Provider } from '../../shared/providers.js';
import { keyed } from '../patch.js';
import { AnalyticsView } from './analytics-view.js';
import { analyticsCard, analyticsPicker, DataTable, textNode, type UsageFormat } from './usage-components.js';

export type InsightsAction =
  | { type: 'analytics:patchPreferences'; patch: AnalyticsPreferencesPatch }
  | { type: 'analytics:configureByokKey' }
  | { type: 'analytics:prepareAdvice'; provider: Provider; mode: 'advice' | 'optimizer'; includePromptSamples: boolean }
  | { type: 'analytics:sendAdvice'; sealId: string }
  | { type: 'analytics:feedbackAdvice'; adviceId: string; verdict: AdviceFeedbackVerdict; snoozeDays?: number };

export interface AdvicePreviewState {
  provider: Provider;
  sealId: string;
  endpoint: string;
  bodyJson: string;
  sha256: string;
  metricCount: number;
  includesPromptSamples: boolean;
}

export interface AdviceResultState {
  sealId: string;
  status: 'ok' | 'error' | 'invalidated';
  recommendations?: readonly AdviceRecommendation[];
  error?: string;
}

const adviceProviders = [
  ['anthropic', 'Anthropic Messages'],
  ['openai-compatible', 'OpenAI-compatible'],
] as const;

const adviceModes = [
  ['advice', 'AI Advice'],
  ['optimizer', 'Usage Optimizer'],
] as const;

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
  private mode: 'advice' | 'optimizer' = 'advice';
  private includePromptSamples = false;
  private hasApiKey = false;
  private feedback: AdviceFeedbackSummary = { entries: [], appliedCount: 0, helpfulCount: 0, snoozedIds: [] };
  private preview: AdvicePreviewState | undefined;
  private result: AdviceResultState | undefined;
  private syncedModel: string | undefined;
  private modelDraft = '';
  private syncedBaseUrl: string | undefined;
  private baseUrlDraft = '';
  private copiedRuleId: string | undefined;

  constructor(private readonly send: (action: InsightsAction) => void) { super(); }

  override supports(snapshot: ProviderAnalyticsSnapshot): boolean {
    return snapshot.capabilities.tokens;
  }

  override reset(): void {
    this.preview = undefined;
    this.result = undefined;
    this.copiedRuleId = undefined;
  }

  setAdviceState(hasApiKey: boolean, feedback: AdviceFeedbackSummary): void {
    this.hasApiKey = hasApiKey;
    this.feedback = feedback;
  }

  setAdvicePreview(preview: AdvicePreviewState): void {
    this.preview = preview;
    this.result = undefined;
  }

  setAdviceResult(result: AdviceResultState): void {
    this.result = result;
    if (result.status !== 'ok' || this.preview?.sealId === result.sealId) {
      this.preview = undefined;
    }
  }

  render(timeline: AnalyticsTimeline, format: UsageFormat, update: () => void,
    snapshot: ProviderAnalyticsSnapshot, preferences: AnalyticsPreferences): HTMLElement[] {
    if (this.syncedModel !== preferences.advice.model) {
      this.syncedModel = preferences.advice.model;
      this.modelDraft = preferences.advice.model;
    }
    const baseUrl = preferences.advice.baseUrl ?? '';
    if (this.syncedBaseUrl !== baseUrl) {
      this.syncedBaseUrl = baseUrl;
      this.baseUrlDraft = baseUrl;
    }

    const report = buildProviderInsights(snapshot, {
      period: '30d',
      timeZone: timeline.timeZone,
      preferences,
    });

    const split = keyed(document.createElement('div'), 'insights-split');
    split.className = 'insights-split';

    const localColumn = keyed(document.createElement('div'), 'insights-local');
    localColumn.className = 'insights-local';
    localColumn.append(...this.renderLocalColumn(report, snapshot, preferences, format, update));

    const adviceColumn = keyed(document.createElement('div'), 'insights-advice');
    adviceColumn.className = 'insights-advice';
    adviceColumn.append(this.renderAdviceCard(snapshot.provider, preferences, update));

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
      if (report.claudeEfficiency) sections.push(this.claudeEfficiencyCard(report, format));
      if (report.claudeTodayAttribution?.length) sections.push(this.todayAttributionCard(report, format));
    }

    if (snapshot.provider === 'antigravity' && report.antigravitySummary) {
      sections.push(this.antigravityCard(report, format));
    }

    sections.push(this.rulesCard(report, update));

    if (snapshot.provider === 'claude' && report.claudeCostliestTurns?.length) {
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

  private claudeEfficiencyCard(report: ProviderInsightsReport, format: UsageFormat): HTMLElement {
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

  private todayAttributionCard(report: ProviderInsightsReport, format: UsageFormat): HTMLElement {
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
    const visibleRules = report.rules.filter(rule => !this.feedback.snoozedIds.includes(rule.id));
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
    const card = keyed(analyticsCard('Costliest Sessions (Numeric-First)'), 'insights-costliest');
    card.append(this.table.render(
      ['Session', 'Model', 'Turns', 'Tokens', 'API-Eq Cost', 'Driver'],
      (report.claudeCostliestTurns ?? []).map(row => [
        row.sessionKey.slice(0, 12),
        row.model,
        format.number.format(row.turns),
        format.number.format(row.tokens),
        format.amount(row.costUsd),
        row.driver,
      ]),
    ));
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

  private renderAdviceCard(provider: Provider, preferences: AnalyticsPreferences, update: () => void): HTMLElement {
    const { advice } = preferences;
    const card = keyed(analyticsCard('Opt-in BYOK AI Advice & Usage Optimizer'), 'insights-byok');
    const statusBanner = textNode('p', advice.enabled
      ? 'Opt-in · Aggregates Only · Exact Preview Sealed'
      : 'Off by Default — Zero network requests until enabled and previewed.');
    statusBanner.className = 'advice-banner';
    card.append(statusBanner);

    const enabledToggle = this.toggle('Enable BYOK AI Advice', 'advice-enabled', advice.enabled, checked => {
      this.preview = undefined;
      this.send({ type: 'analytics:patchPreferences', patch: { advice: { enabled: checked } } });
    });
    const samplesToggle = this.toggle('Include bounded redacted prompt samples', 'advice-samples', this.includePromptSamples, checked => {
      this.includePromptSamples = checked;
      this.preview = undefined;
      update();
    });
    card.append(enabledToggle, samplesToggle);

    const configGrid = document.createElement('div');
    configGrid.className = 'advice-config';
    configGrid.append(
      analyticsPicker('Mode', 'advice-mode', adviceModes, this.mode, value => {
        if (value === 'advice' || value === 'optimizer') {
          this.mode = value;
          this.preview = undefined;
          update();
        }
      }),
      analyticsPicker('BYOK Provider', 'advice-provider', adviceProviders, advice.provider, value => {
        if (value === 'anthropic' || value === 'openai-compatible') {
          this.preview = undefined;
          this.send({ type: 'analytics:patchPreferences', patch: { advice: { provider: value } } });
        }
      }),
    );
    card.append(configGrid);

    const modelRow = document.createElement('div');
    modelRow.className = 'settings-inline';
    const modelLabel = textNode('label', 'Model ID');
    const modelInput = document.createElement('input');
    modelInput.type = 'text';
    modelInput.dataset.focusId = 'advice-model';
    modelInput.placeholder = advice.provider === 'anthropic' ? 'claude-sonnet-4-6' : 'gpt-4.1-mini';
    modelInput.value = this.modelDraft;
    modelInput.oninput = () => { this.modelDraft = modelInput.value; };
    modelLabel.append(modelInput);
    const saveModel = textNode('button', 'Save model');
    saveModel.type = 'button';
    saveModel.dataset.focusId = 'advice-save-model';
    saveModel.onclick = () => {
      this.preview = undefined;
      this.send({ type: 'analytics:patchPreferences', patch: { advice: { model: this.modelDraft.trim() } } });
    };
    modelRow.append(modelLabel, saveModel);
    card.append(modelRow);

    if (advice.provider === 'openai-compatible') {
      const urlRow = document.createElement('div');
      urlRow.className = 'settings-inline';
      const urlLabel = textNode('label', 'HTTPS endpoint (optional)');
      const urlInput = document.createElement('input');
      urlInput.type = 'text';
      urlInput.dataset.focusId = 'advice-baseurl';
      urlInput.placeholder = 'https://api.openai.com/v1/chat/completions';
      urlInput.value = this.baseUrlDraft;
      urlInput.oninput = () => { this.baseUrlDraft = urlInput.value; };
      urlLabel.append(urlInput);
      const saveUrl = textNode('button', 'Save endpoint');
      saveUrl.type = 'button';
      saveUrl.dataset.focusId = 'advice-save-baseurl';
      saveUrl.onclick = () => {
        const trimmed = this.baseUrlDraft.trim();
        if (trimmed) {
          this.preview = undefined;
          this.send({ type: 'analytics:patchPreferences', patch: { advice: { baseUrl: trimmed } } });
        }
      };
      urlRow.append(urlLabel, saveUrl);
      card.append(urlRow);
    }

    const keyRow = document.createElement('div');
    keyRow.className = 'advice-key-row';
    keyRow.append(textNode('span', this.hasApiKey ? 'API key: Stored in VS Code SecretStorage' : 'API key: Not configured'));
    const keyBtn = textNode('button', this.hasApiKey ? 'Update API Key…' : 'Configure API Key…');
    keyBtn.type = 'button';
    keyBtn.className = 'insights-btn';
    keyBtn.dataset.focusId = 'advice-configure-key';
    keyBtn.onclick = () => this.send({ type: 'analytics:configureByokKey' });
    keyRow.append(keyBtn);
    card.append(keyRow);

    const activePreview = this.preview?.provider === provider ? this.preview : undefined;
    if (activePreview) {
      const seal = document.createElement('div');
      seal.className = 'advice-seal';
      seal.append(
        textNode('p', `SHA-256: ${activePreview.sha256.slice(0, 12)}… · ${activePreview.metricCount} numeric metrics · ${activePreview.includesPromptSamples ? 'redacted samples' : '0 raw prompts'}`),
        textNode('p', `Endpoint: ${activePreview.endpoint}`),
      );
      const details = document.createElement('details');
      details.append(textNode('summary', 'Inspect exact sealed UTF-8 request body'), textNode('pre', activePreview.bodyJson));
      seal.append(details);
      card.append(seal);
    }

    const actions = document.createElement('div');
    actions.className = 'advice-actions';
    const previewBtn = textNode('button', 'Preview Exact Request');
    previewBtn.type = 'button';
    previewBtn.className = 'insights-btn';
    previewBtn.dataset.focusId = 'advice-preview';
    previewBtn.disabled = !advice.enabled || !advice.model.trim();
    previewBtn.onclick = () => this.send({
      type: 'analytics:prepareAdvice',
      provider,
      mode: this.mode,
      includePromptSamples: this.includePromptSamples,
    });

    const sendBtn = textNode('button', 'Send Previewed Request');
    sendBtn.type = 'button';
    sendBtn.className = 'insights-btn insights-btn--primary';
    sendBtn.dataset.focusId = 'advice-send';
    sendBtn.disabled = !activePreview || !advice.enabled;
    sendBtn.onclick = () => {
      if (activePreview) this.send({ type: 'analytics:sendAdvice', sealId: activePreview.sealId });
    };
    actions.append(previewBtn, sendBtn);
    card.append(actions);

    if (this.result) {
      if (this.result.status !== 'ok') {
        const err = textNode('p', this.result.error ?? 'Advice request did not complete.');
        err.className = 'settings-error';
        err.setAttribute('role', 'alert');
        card.append(err);
      } else if (this.result.recommendations?.length) {
        const list = document.createElement('div');
        list.className = 'advice-recommendations';
        for (const rec of this.result.recommendations) {
          if (this.feedback.snoozedIds.includes(rec.id)) continue;
          list.append(this.recommendationCard(rec));
        }
        card.append(list);
      }
    }

    if (this.feedback.appliedCount > 0 || this.feedback.helpfulCount > 0 || this.feedback.comparableDelta) {
      const summary = document.createElement('p');
      summary.className = 'insights-note';
      const parts = [`Applied: ${this.feedback.appliedCount}`, `Helpful: ${this.feedback.helpfulCount}`];
      if (this.feedback.comparableDelta) {
        const d = this.feedback.comparableDelta;
        parts.push(`${d.metric}: ${d.before} → ${d.after} (${d.changePercent > 0 ? '+' : ''}${d.changePercent}%)`);
      }
      summary.textContent = `Effectiveness loop · ${parts.join(' · ')}`;
      card.append(summary);
    }

    return card;
  }

  private recommendationCard(rec: AdviceRecommendation): HTMLElement {
    const box = keyed(document.createElement('article'), `rec-${rec.id}`);
    box.className = 'insight-rule';
    const header = document.createElement('div');
    header.className = 'insight-rule-head';
    header.append(textNode('h3', rec.title), badge(rec.category));
    box.append(header, textNode('p', rec.summary));
    if (rec.estimatedImpact) box.append(textNode('p', `Estimated impact: ${rec.estimatedImpact}`));

    const actions = document.createElement('div');
    actions.className = 'insight-rule-actions';
    const verbs: readonly [AdviceFeedbackVerdict, string, number?][] = [
      ['helpful', 'Helpful'],
      ['not-helpful', 'Not helpful'],
      ['applied', 'Applied'],
      ['snooze', 'Snooze 7d', 7],
    ];
    for (const [verdict, label, snoozeDays] of verbs) {
      const btn = textNode('button', label);
      btn.type = 'button';
      btn.className = 'insights-btn';
      btn.onclick = () => this.send({
        type: 'analytics:feedbackAdvice',
        adviceId: rec.id,
        verdict,
        ...(snoozeDays !== undefined && { snoozeDays }),
      });
      actions.append(btn);
    }
    box.append(actions);
    return box;
  }

  private toggle(label: string, focusId: string, checked: boolean, onChange: (checked: boolean) => void): HTMLLabelElement {
    const wrapper = document.createElement('label');
    wrapper.className = 'settings-toggle';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.dataset.focusId = focusId;
    input.onchange = () => onChange(input.checked);
    wrapper.append(input, document.createTextNode(label));
    return wrapper;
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
