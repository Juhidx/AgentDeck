import type { AdviceRecommendation, AnalyticsCapabilities, AnalyticsPreferences, AnalyticsPreferencesPatch, AnalyticsViewTab,
  CompareAnalyticsSnapshot, ExportOptions, IndexingProgress, LocalDataInventoryEntry, ProviderAnalyticsSnapshot } from './analytics';
import { AccountBackupSummary, AccountSummary, AccountSwitchRequest, AutoSwitchPolicy, AutoSwitchSettings,
  FileAccountProvider, isAccountBackupId, isSavedAccountId, MultiAccountProvider, multiAccountProviders,
  readAutoSwitchSettings } from './accounts';
import { AlertQuietSettings, AlertSettings, AlertSnapshot, isSnoozeMinutes, parseAlertSettingsPatch } from './alerts';
import { eventIdentifier, relayJobIdentifier } from './events';
import { LiveTreeNode } from './live-tree';
import { isLiveProvider, isProvider, isQuotaProvider, LiveProvider, normalizeProviderOrder, type Provider } from './providers';
import { AccountQuotaCardSnapshot, QuotaPace, type QuotaPercentMode, type QuotaRefreshTarget, UsageQuotaSnapshot } from './quotas';
import type { DurableJobSummary, McpAdapterStatus, QuotaAdvisory, RelayLogStream } from './relay';
import { LiveSession } from './sessions';
import { object } from './validation';

export type SidebarTab = 'quotas' | 'live' | 'alerts' | 'relay';
export type LiveRow = LiveSession & { dismissibleAt: number };
export type ContextTitleProvider = 'codex' | 'antigravity';
export type DashboardQuota = UsageQuotaSnapshot & { pace?: Partial<Record<string, QuotaPace>> };
export interface QuotaOptIns {
  codexResetGrants: boolean;
  claudeUsageLimits: boolean;
}
export type HookCardProvider = 'cursor' | 'kimi';
export type HookCardStatus = 'configured' | 'needs-setup' | 'unreadable' | 'runtime-unavailable';
export interface HookCardsUpdate {
  type: 'quotas:hookStatus';
  providers: Record<HookCardProvider, HookCardStatus>;
}

export interface LiveDismissRequest {
  type: 'live:dismissSession';
  provider: LiveProvider;
  sessionId: string;
  lastOccurredAt: string;
}

export type AccountPanelRequest =
  | { type: 'accounts:read'; provider: MultiAccountProvider; requestId: string }
  | ({ type: 'accounts:action'; action: 'switch' } & AccountSwitchRequest)
  | { type: 'accounts:action'; action: 'rename'; provider: MultiAccountProvider; accountId: string }
  | { type: 'accounts:action'; action: 'importCurrent'; provider: MultiAccountProvider }
  | { type: 'accounts:action'; action: 'backup' | 'lock' | 'unlock'; provider: FileAccountProvider }
  | { type: 'accounts:action'; action: 'signIn' | 'importLegacy'; provider: 'codex' }
  | { type: 'accounts:action'; action: 'signInAntigravity'; provider: 'antigravity' }
  | { type: 'accounts:action'; action: 'restore'; provider: FileAccountProvider; backupId: string }
  | { type: 'accounts:patchPolicy'; provider: FileAccountProvider; settings: AutoSwitchSettings };

export type WebviewToExtension =
  | { type: 'ready'; tab?: SidebarTab }
  | ({ type: 'quotas:refresh' } & ({ provider?: never; accountId?: never } | QuotaRefreshTarget))
  | { type: 'copilot:signIn' }
  | { type: 'live:titleSettings' }
  | { type: 'ui:toggleMaskEmails' }
  | { type: 'ui:togglePercentMode' }
  | { type: 'ui:setProviderOrder'; order: Provider[] }
  | { type: 'ui:openSettings'; query?: string }
  | { type: 'ui:copySummary' }
  | { type: 'ui:showDiagnostics' }
  | { type: 'ui:openHookSetup' }
  | { type: 'tab:select'; tab: SidebarTab }
  | { type: 'alerts:patchSettings'; requestId: string; patch: Partial<AlertSettings> }
  | { type: 'alerts:toggleSnooze'; minutes?: number; indefinite?: never }
  | { type: 'alerts:toggleSnooze'; indefinite: true; minutes?: never }
  | { type: 'relay:cancel'; jobId: string; cancelId: string }
  | { type: 'relay:recover'; jobId: string; recoverId: string }
  | { type: 'relay:logs'; jobId: string; logsId: string }
  | { type: 'relay:review' | 'relay:apply' | 'relay:abandon'; jobId: string; reviewId: string }
  | LiveDismissRequest
  | AccountPanelRequest;

export interface UiFeedback<Scope extends FeedbackScope = FeedbackScope> {
  type: 'ui:feedback';
  scope: Scope;
  level: 'info' | 'warn' | 'error';
  message: string;
  code?: string;
}

export type ActivityFeedbackScope = 'live' | 'live:dismissSession' | 'alerts' | 'alerts:snooze';
export type FeedbackScope = ActivityFeedbackScope | 'alerts:settings' | 'quotas' | 'accounts' | 'copilot' |
  'diagnostics' | 'hookSetup' | 'settings' | 'privacy' | 'summary' | 'quotaDisplay';

export type AlertSettingsResult =
  | { type: 'alerts:settingsResult'; requestId: string; outcome: 'saved' }
  | { type: 'alerts:settingsResult'; requestId: string; outcome: 'failed'; feedback: UiFeedback<'alerts:settings'> };

export type ActivityMessage =
  | { type: 'live:update'; rows: LiveRow[]; tree: LiveTreeNode[]; activeCount: number }
  | { type: 'alerts:update'; snapshot: AlertSnapshot }
  | { type: 'alerts:strip'; desktopEnabled: boolean; sound: boolean; latest?: AlertSnapshot['history'][number]['event'] }
  | AlertSettingsResult
  | { type: 'alerts:quiet'; settings: AlertQuietSettings }
  | { type: 'alerts:snoozeSaved' }
  | { type: 'live:clearTitles' }
  | UiFeedback<ActivityFeedbackScope>;

export type RelaySidebarJob = DurableJobSummary & {
  cancelId?: string;
  recoverId?: string;
  reviewId?: string;
  logsId?: string;
  logSizes?: { stream: RelayLogStream; bytes: number }[];
};

export type RelayJobsUpdate =
  | { type: 'relay:update'; status: 'available'; jobs: RelaySidebarJob[] }
  | { type: 'relay:update'; status: 'unavailable' };

export interface RelayRunningCountUpdate {
  type: 'relay:runningCount';
  count: number;
}

export interface RelayHealthUpdate {
  type: 'relay:healthUpdate';
  adapters: McpAdapterStatus[];
  advisories: QuotaAdvisory[];
}

export interface RelayCancelResult {
  type: 'relay:cancelResult';
  jobId: string;
  outcome: 'requested' | 'unavailable' | 'failed';
}

export interface RelayRecoverResult {
  type: 'relay:recoverResult';
  jobId: string;
  outcome: 'recovered' | 'blocked' | 'unavailable' | 'failed';
}

export interface RelayLogsResult {
  type: 'relay:logsResult';
  jobId: string;
  outcome: 'opened' | 'empty' | 'unavailable' | 'failed';
}

export interface RelayReviewResult {
  type: 'relay:reviewResult';
  jobId: string;
  outcome: 'opened' | 'dismissed' | 'unavailable' | 'failed' | 'unsupported_content' | 'unchanged';
}

export interface RelayApplyResult {
  type: 'relay:applyResult';
  jobId: string;
  outcome: 'applied' | 'dismissed' | 'unavailable' | 'failed' | 'unchanged' | 'review_changed' |
    'drift_blocked' | 'scope_rejected' | 'rolled_back' | 'recovery_required';
}

export interface RelayAbandonResult {
  type: 'relay:abandonResult';
  jobId: string;
  outcome: 'abandoned' | 'cleanup_pending' | 'dismissed' | 'unavailable' | 'failed' | 'already_applied' | 'recovery_required';
}

export type AccountPanelMessage =
  | ({ type: 'accounts:details'; provider: MultiAccountProvider; requestId: string } & (
    { status: 'available'; accounts: AccountSummary[]; backups: AccountBackupSummary[];
      policy: AutoSwitchPolicy; lockUntil?: string; autoSwitchBlock?: string } |
    { status: 'unavailable'; message: string; code?: string }
  ))
  | { type: 'accounts:readRejected' }
  | { type: 'accounts:busy'; busy: boolean }
  | { type: 'accounts:changed'; provider: FileAccountProvider }
  | { type: 'accounts:policySaved'; provider: FileAccountProvider }
  | UiFeedback<'accounts'>;

export interface SavedQuotasUpdate {
  type: 'quotas:update';
  cards: (AccountQuotaCardSnapshot & { pace?: DashboardQuota['pace'] })[];
  // Provider results streamed during a full refresh omit the completion timestamp.
  updatedAt?: string;
  targeted?: true;
}

export type ExtensionToWebview =
  | { type: 'quotas:profile'; snapshot: DashboardQuota }
  | ({ type: 'quotas:optIns' } & QuotaOptIns)
  | { type: 'quotas:display'; percentMode: QuotaPercentMode }
  | { type: 'quotas:contextTitles'; provider: ContextTitleProvider; titles: Record<string, string> }
  | SavedQuotasUpdate
  | { type: 'quotas:refreshResult'; target: QuotaRefreshTarget; error?: string; code?: string }
  | HookCardsUpdate
  | ActivityMessage
  | RelayJobsUpdate
  | RelayRunningCountUpdate
  | RelayHealthUpdate
  | RelayCancelResult
  | RelayRecoverResult
  | RelayReviewResult
  | RelayApplyResult
  | RelayAbandonResult
  | RelayLogsResult
  | AccountPanelMessage
  | { type: 'ui:maskEmails'; enabled: boolean }
  | { type: 'ui:maskEmailsSaved' }
  | { type: 'ui:percentModeSaved' }
  | { type: 'ui:providerOrder'; order: Provider[] }
  | UiFeedback<'quotas' | 'copilot' | 'diagnostics' | 'hookSetup' | 'settings' | 'privacy' | 'summary' | 'quotaDisplay'>;

export function parseWebviewMessage(input: unknown): WebviewToExtension | undefined {
  const value = object(input);
  if (!value) return;
  switch (value.type) {
    case 'ready':
      if (value.tab === undefined) return { type: value.type };
      if (isSidebarTab(value.tab)) return { type: value.type, tab: value.tab };
      return;
    case 'quotas:refresh': {
      const { provider, accountId } = value;
      if (provider === undefined && accountId === undefined) return { type: value.type };
      if (!isQuotaProvider(provider)) return;
      if (accountId === undefined) return { type: value.type, provider };
      if (provider !== 'copilot' && isSavedAccountId(accountId)) return { type: value.type, provider, accountId };
      return;
    }
    case 'copilot:signIn':
    case 'live:titleSettings':
    case 'ui:toggleMaskEmails':
    case 'ui:togglePercentMode':
    case 'ui:copySummary':
    case 'ui:showDiagnostics':
    case 'ui:openHookSetup':
      return { type: value.type };
    case 'ui:openSettings': {
      if (value.query === undefined) return { type: value.type };
      if (typeof value.query !== 'string' || value.query.includes('@')) return;
      const query = value.query.trim();
      return { type: value.type, ...(query && { query }) };
    }
    case 'ui:setProviderOrder': {
      if (!Array.isArray(value.order) || !value.order.length || !value.order.every(isProvider)) return;
      return { type: value.type, order: normalizeProviderOrder(value.order) };
    }
    case 'tab:select':
      if (isSidebarTab(value.tab)) return { type: value.type, tab: value.tab };
      return;
    case 'relay:cancel': {
      const jobId = relayJobIdentifier(value.jobId);
      const cancelId = relayJobIdentifier(value.cancelId);
      if (jobId && cancelId && Object.keys(value).length === 3) return { type: value.type, jobId, cancelId };
      return;
    }
    case 'relay:recover': {
      const jobId = relayJobIdentifier(value.jobId);
      const recoverId = relayJobIdentifier(value.recoverId);
      if (jobId && recoverId && Object.keys(value).length === 3) return { type: value.type, jobId, recoverId };
      return;
    }
    case 'relay:logs': {
      const jobId = relayJobIdentifier(value.jobId);
      const logsId = relayJobIdentifier(value.logsId);
      if (jobId && logsId && Object.keys(value).length === 3) return { type: value.type, jobId, logsId };
      return;
    }
    case 'relay:review':
    case 'relay:apply':
    case 'relay:abandon': {
      const jobId = relayJobIdentifier(value.jobId);
      const reviewId = relayJobIdentifier(value.reviewId);
      if (jobId && reviewId && Object.keys(value).length === 3) return { type: value.type, jobId, reviewId };
      return;
    }
    case 'alerts:patchSettings': {
      const { patch, issue } = parseAlertSettingsPatch(value.patch);
      if (!issue && Object.keys(patch).length === 1 && isSidebarRequestId(value.requestId)) {
        return { type: value.type, requestId: value.requestId, patch };
      }
      return;
    }
    case 'alerts:toggleSnooze':
      if (value.indefinite === true && value.minutes === undefined) return { type: value.type, indefinite: true };
      if (value.indefinite !== undefined) return;
      if (value.minutes === undefined) return { type: value.type };
      if (isSnoozeMinutes(value.minutes)) return { type: value.type, minutes: value.minutes };
      return;
    case 'live:dismissSession': {
      const { provider, lastOccurredAt } = value;
      const sessionId = eventIdentifier(value.sessionId);
      if (sessionId && isLiveProvider(provider) && typeof lastOccurredAt === 'string' &&
          lastOccurredAt.length <= 64 && Number.isFinite(Date.parse(lastOccurredAt))) {
        return { type: value.type, provider, sessionId, lastOccurredAt };
      }
      return;
    }
    case 'accounts:action':
    case 'accounts:read':
    case 'accounts:patchPolicy':
      return parseAccountPanelRequest(value);
  }
}

function isSidebarTab(value: unknown): value is SidebarTab {
  return value === 'quotas' || value === 'live' || value === 'alerts' || value === 'relay';
}

export function isSidebarRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
}

export function parseAccountPanelRequest(input: unknown): AccountPanelRequest | undefined {
  const value = object(input);
  const provider = multiAccountProviders.find(candidate => candidate === value?.provider);
  if (!value || !provider) return;
  if (value.type === 'accounts:read' && isSidebarRequestId(value.requestId)) {
    return { type: value.type, provider, requestId: value.requestId };
  }
  if (value.type === 'accounts:patchPolicy' && provider !== 'antigravity') {
    const settings = readAutoSwitchSettings(value.settings);
    if (settings && (provider === 'codex' ||
        (settings.codexDesktopRestart === undefined && settings.codexBackgroundTokenRefresh === undefined))) {
      return { type: value.type, provider, settings };
    }
  }
  if (value.type !== 'accounts:action') return;
  const { action } = value;
  if ((action === 'switch' || action === 'rename') && isSavedAccountId(value.accountId)) {
    return { type: value.type, action, provider, accountId: value.accountId };
  }
  if (action === 'importCurrent') return { type: value.type, action, provider };
  if (provider === 'antigravity') {
    if (action === 'signInAntigravity') return { type: value.type, action, provider };
    return;
  }
  if (action === 'restore' && isAccountBackupId(value.backupId)) return { type: value.type, action, provider, backupId: value.backupId };
  if ((action === 'signIn' || action === 'importLegacy') && provider === 'codex') return { type: value.type, action, provider };
  if (action === 'backup' || action === 'lock' || action === 'unlock') return { type: value.type, action, provider };
}


type AnalyticsNavigation = {
  provider?: Provider | 'compare';
  accountId?: string;
  tab?: AnalyticsViewTab;
};

export type AnalyticsExtensionToWebview =
  | { type: 'analytics:init'; activeProvider: Provider | 'compare'; activeAccountId: string;
      activeTab: AnalyticsViewTab; accountsByProvider: Record<MultiAccountProvider, AccountSummary[]>;
      snapshots: Partial<Record<Provider, ProviderAnalyticsSnapshot>>; compare?: CompareAnalyticsSnapshot;
      preferences: AnalyticsPreferences; capabilities: Record<Provider, AnalyticsCapabilities> }
  | ({ type: 'analytics:navigate' } & AnalyticsNavigation)
  | { type: 'analytics:snapshot'; provider: Provider; accountId: string; snapshot: ProviderAnalyticsSnapshot; dataRevision: number }
  | { type: 'analytics:progress'; provider: Provider; progress: IndexingProgress }
  | { type: 'analytics:compare'; compare: CompareAnalyticsSnapshot }
  | { type: 'analytics:exportPreview'; previewId: string; format: 'svg-heatmap' | 'svg-amount' | 'svg-card' | 'markdown' | 'csv' | 'json';
      content: string; dataRevision: number; pricingRevision: number }
  | { type: 'analytics:advicePreview'; sealId: string; endpoint: string; bodyJson: string; sha256: string;
      metricCount: number; includesPromptSamples: boolean }
  | { type: 'analytics:adviceResult'; sealId: string; status: 'ok' | 'error' | 'invalidated';
      recommendations?: AdviceRecommendation[]; error?: string }
  | { type: 'analytics:inventory'; entries: LocalDataInventoryEntry[] }
  | { type: 'analytics:preferences'; preferences: AnalyticsPreferences }
  | { type: 'analytics:feedback'; scope: string; level: 'info' | 'warn' | 'error'; message: string };

export type AnalyticsWebviewToExtension =
  | { type: 'analytics:ready' }
  | { type: 'analytics:selectProvider'; provider: Provider | 'compare' }
  | { type: 'analytics:selectAccount'; provider: Provider; accountId: string }
  | { type: 'analytics:selectTab'; tab: AnalyticsViewTab }
  | { type: 'analytics:refresh'; provider?: Provider; force?: boolean }
  | { type: 'analytics:cancelIndexing'; provider?: Provider }
  | { type: 'analytics:openConversation'; provider: Provider; sessionKey: string }
  | { type: 'analytics:resumeSession'; provider: 'claude'; sessionId: string; target: 'extension' | 'cli' }
  | { type: 'analytics:patchPreferences'; patch: AnalyticsPreferencesPatch }
  | { type: 'analytics:refreshPricing' }
  | { type: 'analytics:previewExport'; kind: 'activity-heatmap' | 'amount-heatmap' | 'share-card' | 'markdown' | 'csv' | 'json';
      options: ExportOptions }
  | { type: 'analytics:saveExport'; previewId: string }
  | { type: 'analytics:publishGitHub'; previewId: string; owner: string; repo: string; branch: string; path: string }
  | { type: 'analytics:prepareAdvice'; provider: Provider; mode: 'advice' | 'optimizer'; includePromptSamples: boolean }
  | { type: 'analytics:sendAdvice'; sealId: string }
  | { type: 'analytics:feedbackAdvice'; adviceId: string; verdict: 'helpful' | 'not-helpful' | 'applied' | 'snooze'; snoozeDays?: number }
  | { type: 'analytics:dataAction'; action: 'rebuildIndex' | 'clearQuotaHistory' | 'clearAdvice' | 'clearByokKey' | 'resetUi' | 'clearAllDerived';
      provider?: Provider };
