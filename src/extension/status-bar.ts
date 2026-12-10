import * as vscode from 'vscode';
import { safeAccountLabel } from '../runtime/private-text';
import { activeAlertSnooze } from '../shared/alerts';
import { normalizeProviderOrder, PROVIDER_CATALOG } from '../shared/providers';
import { activeQuotaAccount, contextModelLabel, contextTokenDetails, displayedQuotaPercent, localQuotaWindows,
  quotaPaceDetails, quotaSeriesKey, summarizeQuotaWindows, type AccountQuotaCardSnapshot,
  type QuotaPercentMode, type QuotaRefreshResult, type QuotaWindow, type UsageQuotaSnapshot } from '../shared/quotas';
import type { ActivityStatus } from './activity';
import { projectQuotaPace, quotaWindowDetails, type QuotaHistories } from './quota-presentation';
import type { StatusBarSettings } from './settings';

type StatusItem = Pick<vscode.StatusBarItem, 'name' | 'text' | 'command' | 'tooltip' | 'show' | 'hide' | 'dispose'>;
type QuotaReadingWithWindows = Extract<UsageQuotaSnapshot, { status: 'available' }> | AccountQuotaCardSnapshot;
type StatusQuotaReadings = Omit<QuotaRefreshResult, 'profiles'> & { profiles: Partial<QuotaRefreshResult['profiles']> };
const markdownTableEntities = new Map([['|', '&#124;'], ['<', '&lt;'], ['>', '&gt;']]);

export class StatusBarController implements vscode.Disposable {
  private result: StatusQuotaReadings = { profiles: {}, accounts: [] };
  private histories: QuotaHistories = new Map();
  private activity: ActivityStatus = { activeCount: 0, muted: false };
  private settings: StatusBarSettings = { show: true, format: 'descriptive', percentMode: 'used', contextDisplay: 'auto' };

  constructor(
    private readonly item: StatusItem = vscode.window.createStatusBarItem('agentDeck.quotas', vscode.StatusBarAlignment.Right, 10),
    private readonly contextItem: StatusItem = vscode.window.createStatusBarItem('agentDeck.contextWindow', vscode.StatusBarAlignment.Right, 9),
    private readonly clock = Date.now,
  ) {
    this.item.name = 'AgentDeck';
    this.item.text = '$(dashboard) AgentDeck';
    this.item.command = 'agentDeck.open';
    this.contextItem.name = 'AgentDeck Context Window';
    this.contextItem.command = 'agentDeck.open';
  }

  configure(settings: StatusBarSettings): void {
    this.settings = settings;
    this.render();
  }

  update(result: QuotaRefreshResult, histories: QuotaHistories = new Map()): void {
    this.result = result;
    this.histories = histories;
    this.render();
  }

  updateProvider(snapshot: UsageQuotaSnapshot, accounts: AccountQuotaCardSnapshot[] | undefined, histories: QuotaHistories): void {
    const { provider } = snapshot;
    const nextAccounts = accounts === undefined ? this.result.accounts :
      [...this.result.accounts.filter(card => card.provider !== provider), ...accounts];
    this.result = { profiles: { ...this.result.profiles, [provider]: snapshot }, accounts: nextAccounts };
    const readings = [...Object.values(this.result.profiles), ...nextAccounts];
    this.histories = new Map(readings.map(reading => [reading, histories.get(reading) ?? this.histories.get(reading) ?? []]));
    this.render();
  }

  updateActivity(activity: ActivityStatus): void {
    if (activity.activeCount === this.activity.activeCount && activity.muted === this.activity.muted &&
        activity.snoozedUntil === this.activity.snoozedUntil) return;
    this.activity = activity;
    if (this.settings.show) this.renderQuota();
  }

  private render(): void {
    if (this.settings.show) {
      this.renderQuota();
      this.item.show();
    } else {
      this.item.hide();
    }
    this.renderContext();
  }

  private renderQuota(): void {
    const now = this.clock();
    const { percentMode, format } = this.settings;
    const labels: string[] = [];
    const tooltip = new vscode.MarkdownString();
    const enabledCommands = ['agentDeck.open', 'agentDeck.refresh', 'agentDeck.togglePercentMode', 'agentDeck.snoozeAlerts'];
    if (this.settings.analyticsEnabled) enabledCommands.push('agentDeck.openAnalytics');
    tooltip.isTrusted = { enabledCommands };
    const { profiles, accounts } = this.result;
    const providers = normalizeProviderOrder(this.settings.providerOrder)
      .map(id => PROVIDER_CATALOG[id])
      .filter(provider => provider.quotas);
    for (const { id, shortName, monogram } of providers) {
      const snapshot = profiles[id];
      if (!snapshot) continue;
      const active = activeQuotaAccount(accounts, snapshot.provider);
      const windows = active?.windows ?? (snapshot.status === 'available' ? snapshot.windows : []);
      if (windows.length) {
        const summary = summarizeQuotaWindows(windows, now);
        const name = format === 'descriptive' ? shortName : monogram;
        const percent = summary.usedPercent === null ? 'reset due' : formatStatusPercent(summary.usedPercent, percentMode, format);
        labels.push(`${name} ${percent}`);
      }
      if (snapshot.status === 'available') {
        const localWindows = localQuotaWindows(snapshot.windows, active, now);
        const scope = accounts.some(card => card.provider === snapshot.provider) ? ' local profile' : '';
        if (!active || localWindows.length) this.appendReading(tooltip, `${shortName}${scope}`, snapshot, now, localWindows);
      }
    }
    for (const card of providers.flatMap(({ id }) => accounts.filter(card => card.provider === id))) {
      const marker = card.isActive ? '●' : '○';
      const plan = card.planTier ? ` · ${card.planTier}` : '';
      const label = `${marker} ${PROVIDER_CATALOG[card.provider].shortName} (${safeAccountLabel(card.accountLabel) ?? 'Saved account'})${plan}`;
      this.appendReading(tooltip, label, card, now);
    }
    const direction = format === 'minimal' && labels.length ? `${percentMode === 'used' ? '↑' : '↓'} ` : '';
    const quotaLabel = labels.length ? direction + labels.join(' · ') : 'AgentDeck';
    const { activeCount, muted } = this.activity;
    const snoozedUntil = activeAlertSnooze(this.activity, now);
    const liveLabel = activeCount ? ` · ● ${activeCount} live` : '';
    this.item.text = `$(dashboard) ${quotaLabel}${liveLabel}${muted || snoozedUntil ? ' · $(bell-slash)' : ''}`;
    if (!tooltip.value) tooltip.appendMarkdown('No recent quota readings\n\n');
    const activityLabel = `${activeCount} active or waiting ${activeCount === 1 ? 'session' : 'sessions'}`;
    const snoozeLabel = snoozedUntil === 'indefinite' ? 'Snoozed until resumed' :
      snoozedUntil ? `Snoozed until ${new Date(snoozedUntil).toLocaleString()}` : '';
    const quiet = [muted ? 'Alerts muted' : '', snoozeLabel];
    tooltip.appendText([activityLabel, ...quiet.filter(Boolean)].join(' · ')).appendMarkdown('\n\n');
    const toggleLabel = percentMode === 'used' ? 'Show left instead' : 'Show used instead';
    const muteLabel = snoozedUntil ? 'End snooze' : muted ? 'Unmute alerts' : 'Mute alerts';
    tooltip.appendMarkdown(`[${toggleLabel}](command:agentDeck.togglePercentMode) · ` +
      `[${muteLabel}](command:agentDeck.snoozeAlerts) · ` +
      '[Snooze 30 min](command:agentDeck.snoozeAlerts?%5B30%5D) · ' +
      '[Snooze until resumed](command:agentDeck.snoozeAlerts?%5B%22indefinite%22%5D) · ' +
      '[Open AgentDeck](command:agentDeck.open) · [Refresh quotas](command:agentDeck.refresh)');
    if (this.settings.analyticsEnabled) tooltip.appendMarkdown(' · [Usage Analytics](command:agentDeck.openAnalytics)');
    this.item.tooltip = tooltip;
  }

  private appendReading(tooltip: vscode.MarkdownString, label: string, reading: QuotaReadingWithWindows, now: number,
    windows: readonly QuotaWindow[] = reading.windows): void {
    const observed = Date.parse(reading.observedAt ?? '');
    const received = Number.isFinite(observed) ? ` · Last received ${new Date(observed).toLocaleString()}` : '';
    const cached = 'accountId' in reading && reading.source === 'cached-inactive';
    tooltip.appendMarkdown('**').appendText(label.replace(/\s+/g, ' ')).appendMarkdown('**');
    tooltip.appendText(`${cached ? ' · Cached' : ''}${received}`).appendMarkdown('\n\n');
    if (!windows.length) {
      tooltip.appendMarkdown('Quota unavailable\n\n');
      return;
    }

    const pace = projectQuotaPace(reading, this.histories.get(reading) ?? [], now);
    const resetDate = reading.provider === 'copilot' ? reading.premium.resetDate : undefined;
    const forecasts: string[] = [];
    tooltip.appendMarkdown('| Window | Quota | Reset |\n| :--- | :--- | :--- |\n');
    for (const window of windows) {
      const { name, bar, usage, reset } = quotaWindowDetails(window, now, this.settings.percentMode);
      tooltip.appendMarkdown('| ');
      appendTableText(tooltip, name);
      tooltip.appendMarkdown(' | ');
      if (bar) {
        tooltip.appendMarkdown(`\`${bar}\` `);
        appendTableText(tooltip, usage);
      } else tooltip.appendMarkdown('—');
      tooltip.appendMarkdown(' | ');
      appendTableText(tooltip, reset || (resetDate ? `Reset date ${resetDate}` : '—'));
      tooltip.appendMarkdown(' |\n');
      const forecast = pace[quotaSeriesKey(window)];
      if (forecast?.forecast) forecasts.push(`${name} · ${quotaPaceDetails(forecast)}`);
    }
    tooltip.appendMarkdown('\n');
    for (const forecast of forecasts) {
      tooltip.appendMarkdown('- ').appendText(forecast).appendMarkdown('\n');
    }
    if (forecasts.length) tooltip.appendMarkdown('\n');
  }

  private renderContext(): void {
    const selected = selectContextReadings(this.result, this.settings.contextDisplay, this.clock());
    if (!selected.length) {
      this.contextItem.hide();
      return;
    }
    this.contextItem.text = `$(symbol-numeric) ${selected.map(({ provider, usedPercent }) =>
      `${PROVIDER_CATALOG[provider].shortName} ${Math.round(usedPercent)}%`).join(' · ')}`;
    this.contextItem.tooltip = selected.map(({ provider, usedPercent, model, tokens, observedAt }) => [
      `${PROVIDER_CATALOG[provider].name} context window · ${Math.round(usedPercent)}% used`,
      model,
      tokens,
      `Last received ${new Date(observedAt).toLocaleString()}`,
    ].filter(Boolean).join('\n')).join('\n\n');
    this.contextItem.show();
  }

  dispose(): void {
    this.item.dispose();
    this.contextItem.dispose();
  }
}

function appendTableText(tooltip: vscode.MarkdownString, text: string): void {
  for (const part of text.split(/([|<>])/)) {
    const entity = markdownTableEntities.get(part);
    if (entity) tooltip.appendMarkdown(entity);
    else if (part) tooltip.appendText(part);
  }
}

function formatStatusPercent(usedPercent: number, mode: QuotaPercentMode, format: StatusBarSettings['format']): string {
  const percent = `${displayedQuotaPercent(usedPercent, mode)}%`;
  if (format === 'descriptive') return `${percent} ${mode}`;
  if (format === 'compact') return `${percent}${mode === 'used' ? '↑' : '↓'}`;
  return percent;
}

interface ContextReading {
  provider: 'codex' | 'claude' | 'antigravity';
  usedPercent: number;
  observedAt: number;
  model: string;
  tokens: string | undefined;
}

function selectContextReadings(result: StatusQuotaReadings, display: StatusBarSettings['contextDisplay'],
  now: number): ContextReading[] {
  if (display === 'off') return [];
  const readings = Object.values(result.profiles).flatMap(contextReadings)
    .sort((first, second) => second.observedAt - first.observedAt);
  if (display === 'all') return readings;
  if (display === 'auto') {
    const recent = readings.filter(reading => reading.observedAt >= now - 15 * 60_000);
    return recent.length ? recent : readings.slice(0, 1);
  }
  const provider = display === 'claudeCode' ? 'claude' : display;
  return readings.filter(reading => reading.provider === provider);
}

function contextReadings(snapshot: UsageQuotaSnapshot): ContextReading[] {
  if (snapshot.status !== 'available' || snapshot.provider === 'copilot' || !snapshot.context) return [];
  const context = snapshot.provider === 'claude' ? snapshot.context : snapshot.context.active;
  const observedAt = Date.parse(context.observedAt ?? snapshot.observedAt);
  if (context.usedPercent === null || !Number.isFinite(context.usedPercent) || !Number.isFinite(observedAt)) return [];
  return [{
    provider: snapshot.provider, usedPercent: context.usedPercent, observedAt,
    model: contextModelLabel(context), tokens: contextTokenDetails(context.capacityTokens, context.usedTokens),
  }];
}
