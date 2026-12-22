import { isSavedAccountId, multiAccountProviders, type AccountSummary, type MultiAccountProvider } from './accounts';
import type { AdviceRecommendation, AnalyticsCapabilities, AnalyticsPreferences, AnalyticsPreferencesPatch, AnalyticsViewTab,
  CompareAnalyticsSnapshot, ExportOptions, ExportPalette, ExportScale, ExportTheme, IndexingProgress,
  LocalDataInventoryEntry, ProviderAnalyticsSnapshot, WeeklyEquivalentValue } from './analytics';
import { analyticsCurrencies, analyticsTimeZone } from './analytics-preferences';
import type { AdviceFeedbackSummary, AdviceFeedbackVerdict } from './analytics-insights';
import {
  portableProjectKeyPattern,
  type CrossProviderProjectSnapshot,
  type OverlapPolicy,
  type ReconciliationPreview,
} from './analytics-portable';
import { parseAnalyticsPreferencesPatch } from './analytics-preferences';
import { isClaudeConversationKey } from './analytics';
import { isProvider, type Provider } from './providers';
import type { QuotaSample } from './quotas';
import { object } from './validation';

export const implementedAnalyticsTabs = [
  'today', '7d', '30d', 'allTime', 'sessions', 'projects', 'insights', 'branches', 'export', 'milestones', 'settings',
] as const;
export type ImplementedAnalyticsTab = (typeof implementedAnalyticsTabs)[number];
export type ClaudeResumeTarget = 'extension' | 'cli';

const viewTabs: readonly AnalyticsViewTab[] = [...implementedAnalyticsTabs];

export function isImplementedAnalyticsTab(tab: unknown): tab is ImplementedAnalyticsTab {
  return implementedAnalyticsTabs.some(candidate => candidate === tab);
}

export interface AnalyticsOpenTarget {
  provider?: Provider;
  accountId?: string;
  tab?: AnalyticsViewTab;
}

function isAnalyticsAccount(provider: unknown, accountId: unknown): accountId is string {
  return accountId === 'all' ||
    (multiAccountProviders.some(candidate => candidate === provider) && isSavedAccountId(accountId));
}

function onlyFields(value: Record<string, unknown>, ...fields: string[]): boolean {
  return Object.keys(value).every(key => key === 'type' || fields.includes(key));
}

export function parseAnalyticsOpenTarget(input: unknown): AnalyticsOpenTarget | undefined {
  const value = object(input);
  if (!value) return;
  const { provider, accountId } = value;
  const tab = viewTabs.find(candidate => candidate === value.tab);
  if (!onlyFields(value, 'provider', 'accountId', 'tab') ||
      (provider !== undefined && !isProvider(provider)) ||
      (accountId !== undefined && (!provider || !isAnalyticsAccount(provider, accountId))) ||
      (value.tab !== undefined && !tab)) return;
  return { ...(provider && { provider }), ...(typeof accountId === 'string' && { accountId }), ...(tab && { tab }) };
}

type ImplementedDataAction = 'rebuildIndex' | 'clearQuotaHistory' | 'clearAdvice' | 'clearByokKey' | 'clearImportedBackups' | 'resetUi' | 'clearAllDerived';
const dataActions: readonly ImplementedDataAction[] = [
  'rebuildIndex', 'clearQuotaHistory', 'clearAdvice', 'clearByokKey', 'clearImportedBackups', 'resetUi', 'clearAllDerived',
];
const adviceVerdicts: readonly AdviceFeedbackVerdict[] = ['helpful', 'not-helpful', 'applied', 'snooze'];
const exportPreviewKinds = ['activity-heatmap', 'amount-heatmap', 'share-card', 'markdown', 'csv', 'json'] as const;
const exportOptionKinds: readonly ExportOptions['kind'][] = ['activity-heatmap', 'amount-heatmap', 'share-card', 'summary-table'];
const exportFormats: readonly ExportOptions['format'][] = ['svg', 'md', 'csv', 'json'];
const exportPeriods: readonly ExportOptions['period'][] = ['today', '7d', '30d', 'all'];
const exportRanges = [30, 90, 365] as const;
const exportScales: readonly ExportScale[] = ['quantile', 'log', 'linear'];
const exportPalettes: readonly ExportPalette[] = ['ocean', 'amber', 'violet'];
const exportThemes: readonly ExportTheme[] = ['dark', 'light'];

function parseExportOptions(input: unknown): ExportOptions | undefined {
  const data = object(input);
  if (!data) return;
  if (!onlyFields(data, 'kind', 'format', 'provider', 'period', 'previewId', 'rangeDays', 'sections', 'scale', 'palette', 'theme',
      'timeZone', 'currency', 'costDecimals')) return;
  const kind = exportOptionKinds.find(k => k === data.kind);
  const format = exportFormats.find(f => f === data.format);
  const period = exportPeriods.find(p => p === data.period);
  const provider = data.provider === 'compare' || isProvider(data.provider) ? data.provider : undefined;
  if (!kind || !format || !period || !provider) return;
  const sections = data.sections;
  if (sections !== undefined && (kind !== 'share-card' || format !== 'svg' || !Array.isArray(sections) ||
      !sections.length || sections.length > 3 || new Set(sections).size !== sections.length ||
      sections.some(section => typeof section !== 'string' || !['tokens', 'cost', 'coverage'].includes(section)))) return;
  const rangeDays = data.rangeDays === undefined ? undefined : exportRanges.find(r => r === data.rangeDays);
  if (data.rangeDays !== undefined && rangeDays === undefined) return;
  const scale = data.scale === undefined ? undefined : exportScales.find(s => s === data.scale);
  if (data.scale !== undefined && scale === undefined) return;
  const palette = data.palette === undefined ? undefined : exportPalettes.find(p => p === data.palette);
  if (data.palette !== undefined && palette === undefined) return;
  const theme = data.theme === undefined ? undefined : exportThemes.find(t => t === data.theme);
  if (data.theme !== undefined && theme === undefined) return;
  const timeZone = data.timeZone === undefined ? undefined : analyticsTimeZone(data.timeZone);
  if (data.timeZone !== undefined && timeZone === undefined) return;
  const currency = data.currency === undefined ? undefined : analyticsCurrencies.find(c => c === data.currency);
  if (data.currency !== undefined && currency === undefined) return;
  const costDecimals = data.costDecimals === undefined ? undefined
    : (data.costDecimals === 2 || data.costDecimals === 3 || data.costDecimals === 4 ? data.costDecimals : undefined);
  if (data.costDecimals !== undefined && costDecimals === undefined) return;
  return {
    kind, format, provider, period, ...(sections && { sections }),
    ...(rangeDays !== undefined && { rangeDays }),
    ...(scale && { scale }),
    ...(palette && { palette }),
    ...(theme && { theme }),
    ...(timeZone && { timeZone }),
    ...(currency && { currency }),
    ...(costDecimals !== undefined && { costDecimals }),
  };
}

function isSafeRepoSegment(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(value) && value !== '.' && value !== '..';
}

function isSafeBranch(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._/-]{1,128}$/.test(value) &&
    !value.startsWith('/') && !value.endsWith('/') && !value.includes('..') && !value.includes('//');
}

function isSafeRepoPath(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._/-]{1,200}$/.test(value) &&
    !value.startsWith('/') && !value.endsWith('/') && !value.includes('..') && !value.includes('//');
}

// Inspecting the message shape does not authorize an account, session or action.
// The panel resolves selections against its current data before using them.
export function parseAnalyticsWebviewMessage(input: unknown): AnalyticsWebviewToExtension | undefined {
  const value = object(input);
  if (!value) return;
  const { type, provider, accountId } = value;
  switch (type) {
    case 'analytics:ready':
    case 'analytics:refreshPricing':
    case 'analytics:invalidateAdvice':
    case 'analytics:configureByokKey':
      if (onlyFields(value)) return { type };
      return;
    case 'analytics:selectProvider':
      if (onlyFields(value, 'provider') && (isProvider(provider) || provider === 'compare')) return { type, provider };
      return;
    case 'analytics:selectAccount':
      if (onlyFields(value, 'provider', 'accountId') && isProvider(provider) && isAnalyticsAccount(provider, accountId)) {
        return { type, provider, accountId };
      }
      return;
    case 'analytics:selectTab': {
      const tab = viewTabs.find(candidate => candidate === value.tab);
      if (onlyFields(value, 'tab') && tab) return { type, tab };
      return;
    }
    case 'analytics:refresh':
    case 'analytics:cancelIndexing': {
      if (provider !== undefined && !isProvider(provider)) return;
      const scope = provider === undefined ? {} : { provider };
      if (type === 'analytics:cancelIndexing') {
        if (onlyFields(value, 'provider')) return { type, ...scope };
        return;
      }
      const { force } = value;
      if (onlyFields(value, 'provider', 'force') && (force === undefined || typeof force === 'boolean')) {
        return { type, ...scope, ...(force !== undefined && { force }) };
      }
      return;
    }
    case 'analytics:showTurnSnippet': {
      const { sessionKey, turnKey } = value;
      if (onlyFields(value, 'sessionKey', 'turnKey') && isClaudeConversationKey(sessionKey) && isClaudeConversationKey(turnKey)) {
        return { type, sessionKey, turnKey };
      }
      return;
    }
    case 'analytics:openConversation': {
      const { sessionKey } = value;
      if (onlyFields(value, 'provider', 'sessionKey') && isProvider(provider) && typeof sessionKey === 'string' &&
          (provider === 'claude' ? isClaudeConversationKey(sessionKey) : /^[a-f0-9]{64}$/.test(sessionKey))) {
        return { type, provider, sessionKey };
      }
      return;
    }
    case 'analytics:resumeSession': {
      const { sessionKey, target } = value;
      if (onlyFields(value, 'provider', 'sessionKey', 'target') && provider === 'claude' &&
          (target === 'extension' || target === 'cli') && isClaudeConversationKey(sessionKey)) {
        return { type, provider, sessionKey, target };
      }
      return;
    }
    case 'analytics:patchPreferences': {
      const patch = parseAnalyticsPreferencesPatch(value.patch);
      if (onlyFields(value, 'patch') && patch) return { type, patch };
      return;
    }
    case 'analytics:dataAction': {
      const action = dataActions.find(candidate => candidate === value.action);
      if (!onlyFields(value, 'action', 'provider') || !action || (provider !== undefined && !isProvider(provider))) return;
      if (action === 'clearQuotaHistory' && !provider) return;
      return { type, action, ...(provider && { provider }) };
    }
    case 'analytics:prepareAdvice': {
      const { mode, includePromptSamples } = value;
      if (onlyFields(value, 'provider', 'mode', 'includePromptSamples') && isProvider(provider) &&
          (mode === 'advice' || mode === 'optimizer') && typeof includePromptSamples === 'boolean') {
        return { type, provider, mode, includePromptSamples };
      }
      return;
    }
    case 'analytics:sendAdvice': {
      const { sealId } = value;
      if (onlyFields(value, 'sealId') && typeof sealId === 'string' && /^[a-f0-9]{16,64}$/.test(sealId)) {
        return { type, sealId };
      }
      return;
    }
    case 'analytics:feedbackAdvice': {
      const { adviceId, snoozeDays } = value;
      const verdict = adviceVerdicts.find(candidate => candidate === value.verdict);
      if (onlyFields(value, 'adviceId', 'verdict', 'snoozeDays') &&
          typeof adviceId === 'string' && adviceId.length > 0 && adviceId.length <= 128 && verdict &&
          (snoozeDays === undefined || (typeof snoozeDays === 'number' && Number.isInteger(snoozeDays) && snoozeDays >= 1 && snoozeDays <= 90))) {
        return { type, adviceId, verdict, ...(snoozeDays !== undefined && { snoozeDays }) };
      }
      return;
    }
    case 'analytics:previewExport': {
      const kind = exportPreviewKinds.find(candidate => candidate === value.kind);
      const options = parseExportOptions(value.options);
      const { requestId } = value;
      if (requestId !== undefined && (typeof requestId !== 'number' || !Number.isSafeInteger(requestId) || requestId < 1)) return;
      if (onlyFields(value, 'kind', 'options', 'requestId') && kind && options) {
        return { type, kind, options, ...(requestId !== undefined && { requestId }) };
      }
      return;
    }
    case 'analytics:saveBadge':
      if (onlyFields(value, 'badgeId') && typeof value.badgeId === 'string' &&
          /^[a-z]+:[a-z0-9-]{1,64}$/.test(value.badgeId)) return { type, badgeId: value.badgeId };
      return;
    case 'analytics:saveExport': {
      const { previewId } = value;
      if (onlyFields(value, 'previewId') && typeof previewId === 'string' && /^[a-f0-9]{16,64}$/.test(previewId)) {
        return { type, previewId };
      }
      return;
    }
    case 'analytics:publishGitHub': {
      const { previewId, owner, repo, branch, path } = value;
      if (onlyFields(value, 'previewId', 'owner', 'repo', 'branch', 'path') &&
          typeof previewId === 'string' && /^[a-f0-9]{16,64}$/.test(previewId) &&
          isSafeRepoSegment(owner) && isSafeRepoSegment(repo) && isSafeBranch(branch) && isSafeRepoPath(path)) {
        return { type, previewId, owner, repo, branch, path };
      }
      return;
    }
    case 'analytics:exportBackup': {
      const { scope, projectKey } = value;
      if (scope === 'overall' && onlyFields(value, 'scope')) return { type, scope };
      if (scope === 'project' && onlyFields(value, 'scope', 'projectKey') &&
          typeof projectKey === 'string' && portableProjectKeyPattern.test(projectKey)) {
        return { type, scope, projectKey };
      }
      return;
    }
    case 'analytics:previewImportBackup':
      return onlyFields(value) ? { type } : undefined;
    case 'analytics:commitImportBackup': {
      const { importSealId } = value;
      const overlapPolicy: OverlapPolicy | undefined = value.overlapPolicy === undefined ? undefined
        : (value.overlapPolicy === 'keep-higher' || value.overlapPolicy === 'combine' ? value.overlapPolicy : undefined);
      if (onlyFields(value, 'importSealId', 'overlapPolicy') &&
          typeof importSealId === 'string' && /^[a-f0-9]{16,64}$/.test(importSealId) &&
          (value.overlapPolicy === undefined || overlapPolicy !== undefined)) {
        return { type, importSealId, ...(overlapPolicy && { overlapPolicy }) };
      }
      return;
    }
    case 'analytics:listProjects':
    case 'analytics:cancelImport':
      return onlyFields(value) ? { type } : undefined;
    case 'analytics:setProjectLedger':
      if (onlyFields(value, 'projectKey', 'enabled') && typeof value.projectKey === 'string' &&
          portableProjectKeyPattern.test(value.projectKey) && value.projectKey !== 'unattributed' &&
          typeof value.enabled === 'boolean') return { type, projectKey: value.projectKey, enabled: value.enabled };
      return;
    case 'analytics:syncProjectLedger': {
      const projectKey = typeof value.projectKey === 'string' &&
        portableProjectKeyPattern.test(value.projectKey) &&
        value.projectKey !== 'unattributed'
        ? value.projectKey : undefined;
      if (onlyFields(value, 'projectKey') && projectKey) return { type, projectKey };
      return;
    }
  }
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
  | { type: 'analytics:accounts'; provider: MultiAccountProvider; accounts: AccountSummary[]; activeAccountId: string }
  | { type: 'analytics:snapshot'; provider: Provider; accountId: string; snapshot: ProviderAnalyticsSnapshot; dataRevision: number }
  | { type: 'analytics:progress'; provider: Provider; progress: IndexingProgress }
  | { type: 'analytics:quotaHistory'; provider: MultiAccountProvider; accountId: string;
      outcome: { status: 'available'; samples: readonly QuotaSample[] } | { status: 'unreadable' } }
  | { type: 'analytics:weeklyValue'; provider: MultiAccountProvider; accountId: string;
      outcome: WeeklyEquivalentValue | { status: 'unreadable' } }
  | { type: 'analytics:comparisonWeek'; provider: MultiAccountProvider; outcome: WeeklyEquivalentValue | { status: 'unreadable' } }
  | { type: 'analytics:compare'; compare: CompareAnalyticsSnapshot }
  | { type: 'analytics:exportPreview'; requestId?: number; previewId: string; format: 'svg-heatmap' | 'svg-amount' | 'svg-card' | 'markdown' | 'csv' | 'json';
      content: string; dataRevision: number; pricingRevision: number }
  | { type: 'analytics:advicePreview'; sealId: string; endpoint: string; bodyJson: string; sha256: string;
      metricCount: number; includesPromptSamples: boolean }
  | { type: 'analytics:adviceResult'; sealId: string; status: 'ok' | 'error' | 'invalidated';
      recommendations?: AdviceRecommendation[]; error?: string }
  | { type: 'analytics:adviceState'; hasApiKey: boolean; feedback: AdviceFeedbackSummary }
  | { type: 'analytics:inventory'; entries: LocalDataInventoryEntry[] }
  | { type: 'analytics:importPreview'; preview: ReconciliationPreview }
  | { type: 'analytics:crossProjects'; projects: CrossProviderProjectSnapshot[] }
  | { type: 'analytics:sessionMetadata'; provider: Provider; entries: Record<string, import('./analytics').SessionDisplayMetadata> }
  | { type: 'analytics:milestones'; earnedDates: Record<string, string> }
  | { type: 'analytics:preferences'; preferences: AnalyticsPreferences }
  | { type: 'analytics:feedback'; scope: string; level: 'info' | 'warn' | 'error'; message: string };

export type AnalyticsWebviewToExtension =
  | { type: 'analytics:ready' }
  | { type: 'analytics:selectProvider'; provider: Provider | 'compare' }
  | { type: 'analytics:selectAccount'; provider: Provider; accountId: string }
  | { type: 'analytics:selectTab'; tab: AnalyticsViewTab }
  | { type: 'analytics:refresh'; provider?: Provider; force?: boolean }
  | { type: 'analytics:cancelIndexing'; provider?: Provider }
  | { type: 'analytics:showTurnSnippet'; sessionKey: string; turnKey: string }
  | { type: 'analytics:openConversation'; provider: Provider; sessionKey: string }
  | { type: 'analytics:resumeSession'; provider: 'claude'; sessionKey: string; target: ClaudeResumeTarget }
  | { type: 'analytics:patchPreferences'; patch: AnalyticsPreferencesPatch }
  | { type: 'analytics:refreshPricing' }
  | { type: 'analytics:invalidateAdvice' }
  | { type: 'analytics:configureByokKey' }
  | { type: 'analytics:previewExport'; requestId?: number; kind: 'activity-heatmap' | 'amount-heatmap' | 'share-card' | 'markdown' | 'csv' | 'json';
      options: ExportOptions }
  | { type: 'analytics:saveBadge'; badgeId: string }
  | { type: 'analytics:saveExport'; previewId: string }
  | { type: 'analytics:publishGitHub'; previewId: string; owner: string; repo: string; branch: string; path: string }
  | { type: 'analytics:exportBackup'; scope: 'overall'; projectKey?: never }
  | { type: 'analytics:exportBackup'; scope: 'project'; projectKey: string }
  | { type: 'analytics:previewImportBackup' }
  | { type: 'analytics:commitImportBackup'; importSealId: string; overlapPolicy?: OverlapPolicy }
  | { type: 'analytics:listProjects' }
  | { type: 'analytics:cancelImport' }
  | { type: 'analytics:setProjectLedger'; projectKey: string; enabled: boolean }
  | { type: 'analytics:syncProjectLedger'; projectKey: string }
  | { type: 'analytics:prepareAdvice'; provider: Provider; mode: 'advice' | 'optimizer'; includePromptSamples: boolean }
  | { type: 'analytics:sendAdvice'; sealId: string }
  | { type: 'analytics:feedbackAdvice'; adviceId: string; verdict: 'helpful' | 'not-helpful' | 'applied' | 'snooze'; snoozeDays?: number }
  | { type: 'analytics:dataAction'; action: 'rebuildIndex' | 'clearQuotaHistory' | 'clearAdvice' | 'clearByokKey' | 'clearImportedBackups' | 'resetUi' | 'clearAllDerived';
      provider?: Provider };
