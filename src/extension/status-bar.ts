import * as vscode from 'vscode';
import { activeAlertSnooze } from '../shared/alerts';
import { PROVIDER_CATALOG } from '../shared/providers';
import { displayedQuotaPercent, quotaPaceDetails, quotaPoolName, quotaSeriesKey, quotaWarning, quotaWindowName,
  resetWindow, summarizeQuotaWindows, type AccountQuotaCardSnapshot, type QuotaPercentMode, type QuotaRefreshResult,
  type QuotaWindow, type UsageQuotaSnapshot } from '../shared/quotas';
import type { ActivityStatus } from './activity';
import { projectQuotaPace, type QuotaHistories } from './quota-presentation';
import type { StatusBarSettings } from './settings';

type StatusItem = Pick<vscode.StatusBarItem, 'name' | 'text' | 'command' | 'tooltip' | 'show' | 'hide' | 'dispose'>;
type QuotaReadingWithWindows = Extract<UsageQuotaSnapshot, { status: 'available' }> | AccountQuotaCardSnapshot;

export class StatusBarController implements vscode.Disposable {
  private result: QuotaRefreshResult | undefined;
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
    tooltip.isTrusted = { enabledCommands: ['agentDeck.open', 'agentDeck.refresh', 'agentDeck.togglePercentMode', 'agentDeck.snoozeAlerts'] };
    const accounts = this.result?.accounts ?? [];
    for (const snapshot of Object.values(this.result?.profiles ?? {})) {
      const { shortName, monogram } = PROVIDER_CATALOG[snapshot.provider];
      const active = accounts.find(card => card.provider === snapshot.provider && card.isActive &&
        card.status === 'available' && card.source !== 'cached-inactive' && card.windows.length > 0);
      const windows = active?.windows ?? (snapshot.status === 'available' ? snapshot.windows : []);
      if (windows.length) {
        const summary = summarizeQuotaWindows(windows, now);
        const name = format === 'descriptive' ? shortName : monogram;
        const percent = summary.usedPercent === null ? 'reset due' : formatStatusPercent(summary.usedPercent, percentMode, format);
        labels.push(`${name} ${percent}`);
      }
      if (snapshot.status === 'available' && !active) {
        const scope = accounts.some(card => card.provider === snapshot.provider) ? ' local profile' : '';
        this.appendReading(tooltip, `${shortName}${scope}`, snapshot, now);
      }
    }
    for (const card of accounts) {
      const marker = card.isActive ? '●' : '○';
      const plan = card.planTier ? ` · ${card.planTier}` : '';
      const label = `${marker} ${PROVIDER_CATALOG[card.provider].shortName} (${card.accountLabel})${plan}`;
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
    this.item.tooltip = tooltip;
  }

  private appendReading(tooltip: vscode.MarkdownString, label: string, reading: QuotaReadingWithWindows, now: number): void {
    const { observedAt, windows } = reading;
    const received = observedAt ? ` · Last received ${new Date(observedAt).toLocaleString()}` : '';
    const cached = 'accountId' in reading && reading.source === 'cached-inactive';
    const pace = projectQuotaPace(reading, this.histories.get(reading) ?? [], now);
    tooltip.appendMarkdown('**').appendText(label.replace(/\s+/g, ' ')).appendMarkdown('**');
    tooltip.appendText(`${cached && observedAt ? ' · Cached' : ''}${received}`).appendMarkdown('\n\n');
    for (const window of windows) {
      tooltip.appendMarkdown('- ').appendText(describeWindow(window, now, this.settings.percentMode)).appendMarkdown('\n');
      const forecast = pace[quotaSeriesKey(window)];
      if (forecast?.forecast) tooltip.appendMarkdown('  - ').appendText(quotaPaceDetails(forecast)).appendMarkdown('\n');
    }
    if (!windows.length) tooltip.appendMarkdown('- Quota unavailable\n');
    tooltip.appendMarkdown('\n');
  }

  private renderContext(): void {
    const selected = selectContextReadings(this.result, this.settings.contextDisplay, this.clock());
    if (!selected.length) {
      this.contextItem.hide();
      return;
    }
    this.contextItem.text = `$(symbol-numeric) ${selected.map(({ provider, usedPercent }) =>
      `${PROVIDER_CATALOG[provider].shortName} ${Math.round(usedPercent)}%`).join(' · ')}`;
    this.contextItem.tooltip = selected.map(({ provider, usedPercent }) =>
      `${PROVIDER_CATALOG[provider].name} context window · ${Math.round(usedPercent)}% used`).join('\n');
    this.contextItem.show();
  }

  dispose(): void {
    this.item.dispose();
    this.contextItem.dispose();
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
}

function selectContextReadings(result: QuotaRefreshResult | undefined, display: StatusBarSettings['contextDisplay'],
  now: number): ContextReading[] {
  if (!result || display === 'off') return [];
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
  return [{ provider: snapshot.provider, usedPercent: context.usedPercent, observedAt }];
}

function describeWindow(window: QuotaWindow, now: number, mode: QuotaPercentMode): string {
  const period = resetWindow(window.durationMinutes);
  const limit = period ? quotaWindowName(period) : window.kind === 'primary' ? 'Primary limit' : 'Secondary limit';
  const name = window.pool ? `${quotaPoolName(window.pool)} · ${limit}` : limit;
  const reset = Date.parse(window.resetsAt ?? '');
  if (reset <= now) return `${name} · Reset due`;
  const used = Math.round(window.usedPercent);
  const filled = Math.min(10, Math.max(0, Math.round(used / 10)));
  const bar = '#'.repeat(filled) + '-'.repeat(10 - filled);
  const warning = quotaWarning(window.usedPercent);
  const resetLabel = Number.isFinite(reset) ? ` · Resets ${new Date(reset).toLocaleString()}` : '';
  const alternate = mode === 'used' ? 'left' : 'used';
  const usage = `${displayedQuotaPercent(window.usedPercent, mode)}% ${mode} (${displayedQuotaPercent(window.usedPercent, alternate)}% ${alternate})`;
  return `${name} · [${bar}] ${usage}${warning ? ` · ${warning}` : ''}${resetLabel}`;
}
