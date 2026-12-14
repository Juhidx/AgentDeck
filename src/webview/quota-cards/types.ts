import type { MultiAccountProvider } from '../../shared/accounts.js';
import type { AccountPanelRequest, ContextTitleProvider, DashboardQuota, QuotaOptIns, SavedQuotasUpdate } from '../../shared/rpc.js';
import type {
  AntigravityContextSnapshot,
  ClaudeContextReading,
  QuotaPace,
  QuotaPercentMode,
  QuotaRefreshTarget,
  QuotaWindow,
} from '../../shared/quotas.js';
import type { PostMessage } from '../dom.js';
import type { DashboardState } from '../state.js';

export type QuotaProviderId = DashboardQuota['provider'];
export type QuotaFor<P extends QuotaProviderId> = Extract<DashboardQuota, { provider: P }>;
export type SavedQuotaCard = SavedQuotasUpdate['cards'][number];
export type AccountActionRequest = Extract<AccountPanelRequest, { type: 'accounts:action' }>;

export interface QuotaRowModel {
  key: string;
  window: QuotaWindow;
  scope: string;
  pace?: QuotaPace | undefined;
  expandedName: string;
  collapsedName: string;
  usageOverride?: string;
  collapsedUsageOverride?: string;
  extraNote?: string;
}

export interface QuotaGroupModel {
  key: string;
  title: string;
  rows: QuotaRowModel[];
}

export interface CardAction {
  key: string;
  label: string;
  focusId: string;
  onClick: () => void;
}

export interface CardEmptyState {
  message: string;
  collapsedSummary?: string;
  actions?: CardAction[];
}

export type ContextCardModel =
  | { kind: 'conversations'; provider: ContextTitleProvider; label: string; snapshot: AntigravityContextSnapshot }
  | { kind: 'single'; label: string; reading: ClaudeContextReading };

export interface QuotaCardHeaderModel {
  title: string;
  isActive: boolean;
  isCached?: boolean;
  planTier?: string;
  subtitle?: string;
  switchAction?: { provider: MultiAccountProvider; accountId: string; accountLabel: string };
  refreshTarget: QuotaRefreshTarget;
  refreshLabel: string;
}

export interface QuotaCardFooterModel {
  label: string;
  observedAt: string;
}

export interface QuotaCardHost {
  readonly state: DashboardState;
  readonly postMessage: PostMessage;
  percentMode(): QuotaPercentMode;
  optIns(): QuotaOptIns | undefined;
  analyticsEnabled(): boolean;
  contextTitles(provider: ContextTitleProvider): Record<string, string> | undefined;
  wireRefresh(button: HTMLButtonElement, target: QuotaRefreshTarget): void;
  wireAccountAction(button: HTMLButtonElement, request: () => AccountActionRequest | false): void;
}
