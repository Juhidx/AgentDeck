import * as vscode from 'vscode';
import type { QuotaRefreshSettings } from './quota-refresh';

type SettingsWorkspace = Pick<typeof vscode.workspace, 'getConfiguration' | 'onDidChangeConfiguration'>;

export interface ChatTitleSettings {
  enabled: boolean;
  maskEmails: boolean;
}

export interface SettingsChange {
  refreshSchedule: boolean;
  quotas: boolean;
  claudeUsage: boolean;
  chatTitles: boolean;
  antigravityData: boolean;
}

export class ExtensionSettingsService implements vscode.Disposable {
  private readonly changes = new vscode.EventEmitter<SettingsChange>();
  private readonly subscription: vscode.Disposable;
  readonly onChange = this.changes.event;

  constructor(private readonly workspace: SettingsWorkspace = vscode.workspace) {
    this.subscription = workspace.onDidChangeConfiguration(event => {
      const claudeUsage = event.affectsConfiguration('agentDeck.claudeCode.fetchUsageLimits');
      const changes: SettingsChange = {
        claudeUsage,
        refreshSchedule: event.affectsConfiguration('agentDeck.refresh'),
        quotas: claudeUsage || event.affectsConfiguration('agentDeck.copilot.enable') ||
          event.affectsConfiguration('agentDeck.antigravity') || event.affectsConfiguration('agentDeck.codex.fetchResetGrants'),
        chatTitles: event.affectsConfiguration('agentDeck.live'),
        antigravityData: event.affectsConfiguration('agentDeck.antigravity.dataDirectory'),
      };
      if (Object.values(changes).some(Boolean)) this.changes.fire(changes);
    });
  }

  get refresh(): QuotaRefreshSettings {
    const config = this.workspace.getConfiguration('agentDeck.refresh');
    const interval = config.get('activeIntervalMs', 60_000);
    return {
      activeIntervalMs: Number.isFinite(interval) ? Math.min(300_000, Math.max(30_000, interval)) : 60_000,
      pauseWhenUnfocused: config.get('pauseWhenUnfocused', true),
    };
  }

  get chatTitles(): ChatTitleSettings {
    const config = this.workspace.getConfiguration('agentDeck.live');
    return { enabled: config.get('showChatTitles', true), maskEmails: config.get('maskChatTitleEmails', true) };
  }

  get copilotEnabled(): boolean {
    return this.workspace.getConfiguration('agentDeck.copilot').get('enable', true);
  }

  get antigravityEnabled(): boolean {
    return this.workspace.getConfiguration('agentDeck.antigravity').get('enable', true);
  }

  get antigravityCliFallback(): boolean {
    return this.workspace.getConfiguration('agentDeck.antigravity').get('cliFallback', false);
  }

  get antigravityDataDirectory(): string | undefined {
    return this.workspace.getConfiguration('agentDeck.antigravity').get('dataDirectory', '').trim() || undefined;
  }

  get codexResetGrantsEnabled(): boolean {
    return this.workspace.getConfiguration('agentDeck.codex').get('fetchResetGrants', false);
  }

  get claudeUsageEnabled(): boolean {
    return readClaudeUsageEnabled(this.workspace);
  }

  dispose(): void {
    this.subscription.dispose();
    this.changes.dispose();
  }
}

export function readClaudeUsageEnabled(workspace: Pick<SettingsWorkspace, 'getConfiguration'> = vscode.workspace): boolean {
  return workspace.getConfiguration('agentDeck.claudeCode').get('fetchUsageLimits', false);
}
