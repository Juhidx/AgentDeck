import * as vscode from 'vscode';
import { PROVIDER_CATALOG } from '../shared/providers';
import { quotaPoolName, quotaWarning, quotaWindowName, resetWindow, summarizeQuotaWindows, type QuotaRefreshResult,
  type QuotaWindow } from '../shared/quotas';

type QuotaStatusItem = Pick<vscode.StatusBarItem, 'name' | 'text' | 'command' | 'tooltip' | 'show' | 'dispose'>;

export class StatusBarController implements vscode.Disposable {
  constructor(
    private readonly item: QuotaStatusItem = vscode.window.createStatusBarItem('agentDeck.quotas', vscode.StatusBarAlignment.Right),
    private readonly clock = Date.now,
  ) {
    this.item.name = 'AgentDeck';
    this.item.text = '$(dashboard) AgentDeck';
    this.item.command = 'agentDeck.open';
    this.item.show();
  }

  update(result: QuotaRefreshResult): void {
    const now = this.clock();
    const labels: string[] = [];
    const tooltip = new vscode.MarkdownString();
    tooltip.isTrusted = { enabledCommands: ['agentDeck.open', 'agentDeck.refresh'] };
    for (const snapshot of Object.values(result.profiles)) {
      const name = PROVIDER_CATALOG[snapshot.provider].shortName;
      const active = result.accounts.find(card => card.provider === snapshot.provider && card.isActive &&
        card.status === 'available' && card.source !== 'cached-inactive' && card.windows.length > 0);
      const windows = active?.windows ?? (snapshot.status === 'available' ? snapshot.windows : []);
      if (windows.length) {
        const summary = summarizeQuotaWindows(windows, now);
        labels.push(summary.usedPercent === null ? `${name} reset due` : `${name} ${Math.round(summary.usedPercent)}% used`);
      } else if (snapshot.provider === 'claude' && snapshot.status === 'available' && snapshot.context) {
        labels.push(`${name} context ${Math.round(snapshot.context.usedPercent)}%`);
      }
      if (snapshot.status === 'available' && !active) {
        const scope = result.accounts.some(card => card.provider === snapshot.provider) ? ' local profile' : '';
        appendReading(tooltip, `${name}${scope}`, snapshot.windows, now, snapshot.observedAt);
      }
    }
    for (const card of result.accounts) {
      const marker = card.isActive ? '●' : '○';
      const plan = card.planTier ? ` · ${card.planTier}` : '';
      const label = `${marker} ${PROVIDER_CATALOG[card.provider].shortName} (${card.accountLabel})${plan}`;
      appendReading(tooltip, label, card.windows, now, card.observedAt, card.source === 'cached-inactive');
    }
    this.item.text = `$(dashboard) ${labels.length ? labels.join(' · ') : 'AgentDeck'}`;
    if (!tooltip.value) tooltip.appendMarkdown('No recent quota readings\n\n');
    tooltip.appendMarkdown('[Open AgentDeck](command:agentDeck.open) · [Refresh quotas](command:agentDeck.refresh)');
    this.item.tooltip = tooltip;
  }

  dispose(): void {
    this.item.dispose();
  }
}

function appendReading(tooltip: vscode.MarkdownString, label: string, windows: readonly QuotaWindow[],
  now: number, observedAt?: string, cached = false): void {
  const received = observedAt ? ` · Last received ${new Date(observedAt).toLocaleString()}` : '';
  tooltip.appendMarkdown('**').appendText(label.replace(/\s+/g, ' ')).appendMarkdown('**');
  tooltip.appendText(`${cached && observedAt ? ' · Cached' : ''}${received}`).appendMarkdown('\n\n');
  for (const window of windows) {
    tooltip.appendMarkdown('- ').appendText(describeWindow(window, now)).appendMarkdown('\n');
  }
  if (!windows.length) tooltip.appendMarkdown('- Quota unavailable\n');
  tooltip.appendMarkdown('\n');
}

function describeWindow(window: QuotaWindow, now: number): string {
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
  return `${name} · [${bar}] ${used}% used (${Math.max(0, 100 - used)}% left)${warning ? ` · ${warning}` : ''}${resetLabel}`;
}
