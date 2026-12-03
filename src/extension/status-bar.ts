import * as vscode from 'vscode';
import { PROVIDER_CATALOG } from '../shared/providers';
import { summarizeQuotaWindows, type QuotaRefreshResult } from '../shared/quotas';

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
    const details: string[] = [];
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
      if (snapshot.status === 'available') {
        const scope = result.accounts.some(card => card.provider === snapshot.provider) ? ' local profile' : '';
        details.push(`${name}${scope} last received ${new Date(snapshot.observedAt).toLocaleString()}`);
      }
    }
    for (const card of result.accounts) {
      const label = `${PROVIDER_CATALOG[card.provider].shortName} (${card.accountLabel})${card.isActive ? ' · Active' : ''}`;
      const summary = summarizeQuotaWindows(card.windows, now);
      const usage = summary.usedPercent !== null ? `${Math.round(summary.usedPercent)}% used` : card.windows.length ? 'Reset due' : 'Quota unavailable';
      const received = card.observedAt ? ` · ${new Date(card.observedAt).toLocaleString()}` : '';
      const cached = card.source === 'cached-inactive' && card.observedAt ? ' · Cached' : '';
      details.push(`${label} · ${usage}${cached}${received}`);
    }
    this.item.text = `$(dashboard) ${labels.length ? labels.join(' · ') : 'AgentDeck'}`;
    this.item.tooltip = details.length ? details.join('\n') : 'No recent quota readings';
  }

  dispose(): void {
    this.item.dispose();
  }
}
