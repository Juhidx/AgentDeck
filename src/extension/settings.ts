import * as vscode from 'vscode';
import { normalizeProviderOrder, type Provider } from '../shared/providers';
import type { QuotaPercentMode, QuotaProvider } from '../shared/quotas';
import type { QuotaRefreshSettings } from './quota-refresh';

type SettingsWorkspace = Pick<typeof vscode.workspace, 'getConfiguration' | 'onDidChangeConfiguration'>;

export interface ChatTitleSettings {
  enabled: boolean;
  maskEmails: boolean;
}

export interface StatusBarSettings {
  show: boolean;
  format: 'descriptive' | 'compact' | 'minimal';
  percentMode: QuotaPercentMode;
  contextDisplay: 'auto' | 'antigravity' | 'claudeCode' | 'codex' | 'all' | 'off';
  providerOrder?: readonly Provider[];
  analyticsEnabled?: boolean;
}

export type AnalyticsBackgroundIndexMode = 'off' | 'whenExplorerOpen' | 'idle';

export interface SettingsChange {
  refreshSchedule: boolean;
  quotas: boolean;
  claudeUsage: boolean;
  chatTitles: boolean;
  antigravityData: boolean;
  quotaDisplay: boolean;
  analytics: boolean;
  analyticsBackgroundIndex: boolean;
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
          event.affectsConfiguration('agentDeck.codex.enable') || event.affectsConfiguration('agentDeck.claudeCode.enable') ||
          event.affectsConfiguration('agentDeck.antigravity') || event.affectsConfiguration('agentDeck.codex.fetchResetGrants'),
        chatTitles: event.affectsConfiguration('agentDeck.live') || event.affectsConfiguration('agentDeck.privacy.maskEmails'),
        antigravityData: event.affectsConfiguration('agentDeck.antigravity.dataDirectory'),
        analytics: event.affectsConfiguration('agentDeck.analytics.enable'),
        analyticsBackgroundIndex: event.affectsConfiguration('agentDeck.analytics.backgroundIndex'),
        quotaDisplay: event.affectsConfiguration('agentDeck.display') ||
          event.affectsConfiguration('agentDeck.statusBar') || event.affectsConfiguration('agentDeck.contextWindow.display'),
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

  get analyticsEnabled(): boolean {
    return this.workspace.getConfiguration('agentDeck.analytics').get('enable', true);
  }

  get analyticsBackgroundIndex(): AnalyticsBackgroundIndexMode {
    const mode = this.workspace.getConfiguration('agentDeck.analytics').get<string>('backgroundIndex');
    return mode === 'off' || mode === 'idle' ? mode : 'whenExplorerOpen';
  }

  get chatTitles(): ChatTitleSettings {
    const live = this.workspace.getConfiguration('agentDeck.live');
    const privacy = this.workspace.getConfiguration('agentDeck.privacy');
    const maskEmails = privacy.inspect<unknown>('maskEmails')?.globalValue;
    return {
      enabled: live.get('showChatTitles', true),
      maskEmails: typeof maskEmails === 'boolean' ? maskEmails : live.get('maskChatTitleEmails', true),
    };
  }

  async toggleMaskEmails(): Promise<ChatTitleSettings> {
    const privacy = this.workspace.getConfiguration('agentDeck.privacy');
    await privacy.update('maskEmails', !this.chatTitles.maskEmails, vscode.ConfigurationTarget.Global);
    return this.chatTitles;
  }

  get percentMode(): QuotaPercentMode {
    return this.workspace.getConfiguration('agentDeck.display').get<string>('percentMode') === 'left' ? 'left' : 'used';
  }

  async togglePercentMode(): Promise<QuotaPercentMode> {
    const mode = this.percentMode === 'used' ? 'left' : 'used';
    await this.workspace.getConfiguration('agentDeck.display').update('percentMode', mode, vscode.ConfigurationTarget.Global);
    return mode;
  }

  get providerOrder(): Provider[] {
    return normalizeProviderOrder(this.workspace.getConfiguration('agentDeck.display').get<unknown>('providerOrder'));
  }

  async setProviderOrder(order: readonly Provider[]): Promise<Provider[]> {
    const normalized = normalizeProviderOrder(order);
    await this.workspace.getConfiguration('agentDeck.display').update('providerOrder', normalized, vscode.ConfigurationTarget.Global);
    return normalized;
  }

  get statusBar(): StatusBarSettings {
    const config = this.workspace.getConfiguration('agentDeck.statusBar');
    const format = config.get<string>('format');
    const contextDisplay = this.workspace.getConfiguration('agentDeck.contextWindow').get<string>('display');
    return {
      show: config.get('show', true),
      format: format === 'compact' || format === 'minimal' ? format : 'descriptive',
      percentMode: this.percentMode,
      contextDisplay: contextDisplay === 'antigravity' || contextDisplay === 'claudeCode' ||
        contextDisplay === 'codex' || contextDisplay === 'all' || contextDisplay === 'off' ? contextDisplay : 'auto',
      providerOrder: this.providerOrder,
      analyticsEnabled: this.analyticsEnabled,
    };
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
    const directory = this.workspace.getConfiguration('agentDeck.antigravity').get<unknown>('dataDirectory');
    return typeof directory === 'string' ? directory.trim() || undefined : undefined;
  }

  get codexResetGrantsEnabled(): boolean {
    return this.workspace.getConfiguration('agentDeck.codex').get('fetchResetGrants', false);
  }

  fileQuotaEnabled(provider: QuotaProvider): boolean {
    if (provider === 'codex') return this.workspace.getConfiguration('agentDeck.codex').get('enable', true);
    if (provider === 'claude') return this.workspace.getConfiguration('agentDeck.claudeCode').get('enable', true);
    return true;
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
