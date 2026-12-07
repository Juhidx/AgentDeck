import * as vscode from 'vscode';
import { PROVIDER_CATALOG } from '../shared/providers';
import { displayedQuotaPercent, quotaPoolName, quotaWarning, quotaWindowName, resetWindow, summarizeQuotaWindows,
  type QuotaPercentMode, type QuotaRefreshResult, type QuotaWindow, type UsageQuotaSnapshot } from '../shared/quotas';
import type { StatusBarSettings } from './settings';

type StatusItem = Pick<vscode.StatusBarItem, 'name' | 'text' | 'command' | 'tooltip' | 'show' | 'hide' | 'dispose'>;

export class StatusBarController implements vscode.Disposable {
  private result: QuotaRefreshResult | undefined;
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

  update(result: QuotaRefreshResult): void {
    this.result = result;
    this.render();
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
    tooltip.isTrusted = { enabledCommands: ['agentDeck.open', 'agentDeck.refresh', 'agentDeck.togglePercentMode'] };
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
        appendReading(tooltip, `${shortName}${scope}`, snapshot.windows, now, percentMode, snapshot.observedAt);
      }
    }
    for (const card of accounts) {
      const marker = card.isActive ? '●' : '○';
      const plan = card.planTier ? ` · ${card.planTier}` : '';
      const label = `${marker} ${PROVIDER_CATALOG[card.provider].shortName} (${card.accountLabel})${plan}`;
      appendReading(tooltip, label, card.windows, now, percentMode, card.observedAt, card.source === 'cached-inactive');
    }
    const direction = format === 'minimal' && labels.length ? `${percentMode === 'used' ? '↑' : '↓'} ` : '';
    this.item.text = `$(dashboard) ${direction}${labels.length ? labels.join(' · ') : 'AgentDeck'}`;
    if (!tooltip.value) tooltip.appendMarkdown('No recent quota readings\n\n');
    const toggleLabel = percentMode === 'used' ? 'Show left instead' : 'Show used instead';
    tooltip.appendMarkdown(`[${toggleLabel}](command:agentDeck.togglePercentMode) · ` +
      '[Open AgentDeck](command:agentDeck.open) · [Refresh quotas](command:agentDeck.refresh)');
    this.item.tooltip = tooltip;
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

function appendReading(tooltip: vscode.MarkdownString, label: string, windows: readonly QuotaWindow[],
  now: number, mode: QuotaPercentMode, observedAt?: string, cached = false): void {
  const received = observedAt ? ` · Last received ${new Date(observedAt).toLocaleString()}` : '';
  tooltip.appendMarkdown('**').appendText(label.replace(/\s+/g, ' ')).appendMarkdown('**');
  tooltip.appendText(`${cached && observedAt ? ' · Cached' : ''}${received}`).appendMarkdown('\n\n');
  for (const window of windows) {
    tooltip.appendMarkdown('- ').appendText(describeWindow(window, now, mode)).appendMarkdown('\n');
  }
  if (!windows.length) tooltip.appendMarkdown('- Quota unavailable\n');
  tooltip.appendMarkdown('\n');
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
