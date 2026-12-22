import type { AntigravityQuotaPool, Provider } from './providers';
import type { CopilotQuotaSnapshot } from './quotas';

export type IndexedAnalyticsProvider = Extract<Provider, 'claude' | 'codex' | 'antigravity'>;

export function isClaudeConversationKey(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}
export type AnalyticsViewTab = 'today' | '7d' | '30d' | 'allTime' | 'sessions' | 'projects' |
  'insights' | 'branches' | 'export' | 'milestones' | 'settings';

export interface UtcBucketAggregate {
  turns: number;
  sessions: number;
  inputTokens: number;                // Provider-native: Claude non-cached; Codex includes cached; Antigravity fresh-only
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens?: number;        // Claude 5-minute TTL cache writes
  cacheWrite1hTokens?: number;        // Claude 1-hour TTL cache writes
  cacheWriteUnknownTokens?: number;  // Claude cache writes without a reported TTL
  reasoningTokens?: number;           // Codex reasoning subset of outputTokens
  toolCalls?: number;
  patchCalls?: number;
  postPatchToolCalls?: number;
  compactions?: number;
  pricedTokens: number;
  totalTokens: number;
  costUsd: number;                    // USD storage invariant; display currencies multiply at render time
  byModel: Record<string, { tokens: number; costUsd: number; turns: number; effort?: string;
    efforts?: Record<string, number>;
    pricingTokens?: { freshInput: number; cacheRead: number; output: number; cacheWrite5m?: number; cacheWrite1h?: number } }>;
  byProjectHandle?: Record<string, ProjectUsageAggregate>; // HMAC handle -> basename label only
  portableByProjectHandle?: Record<string, ProjectUsageAggregate>; // Canonical repo-level attribution when display grouping diverges
}

export interface ProjectUsageAggregate {
  label: string;
  portableKey?: string;
  tokens: number;
  costUsd: number;
  turns: number;
  pricedTokens?: number;
}

export interface AnalyticsUtcHourIndexV1 {
  schemaVersion: 1;
  provider: IndexedAnalyticsProvider;
  homeHash: string;                   // One index file per canonical root (e.g. per claudeHomes() entry), merged in memory
  updatedAt: string;
  files: Record<string, {             // Keyed by HMAC-SHA256(salt, relPath) — never raw path
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
    byteOffset: number;
    discardingLine?: true;
    archived?: true;
    content?: CodexRolloutFingerprint;
    codex?: CodexAnalyticsResume;
    claudeUsage?: readonly ClaudeIndexedUsage[];
    claudeProjects?: Record<string, ClaudeProjectAttribution>;
    claudeAttribution?: true;
    claudePortableAttribution?: true;
    claudeTurn?: ClaudeTurnBoundary | null;
    claudeInputs?: readonly ClaudeIndexedInput[];
    antigravity?: { session: string; portableSession?: string; steps: readonly AntigravityIndexedStep[] };
    inheritedUsage?: Record<string, UtcBucketAggregate>;
    codexProofs?: CodexLineageProofs;
    zstdHeaderHex?: string;           // <= 18 bytes validated RFC 8878 header (Codex .zst)
    bucketGranularity: 'utc-hour' | 'utc-day'; // Spills to utc-day if >720 distinct hours
    buckets: Record<string, UtcBucketAggregate>; // 'YYYY-MM-DDTHH' or 'YYYY-MM-DD'
  }>;
}

export interface AntigravityIndexedStep {
  checkpoint?: boolean;
  portableOwner?: string;
  step: number;
  observedAt: string;
  model?: string;
  effort?: string;
  tokens: readonly [freshInput: number, cacheRead: number, output: number];
}

export interface ClaudeTurnBoundary {
  session: string;
  turn: string;
  observedAt: string;
}

export interface ClaudeTurnSummary {
  sessionKey: string;
  turnKey: string;
  observedAt: string;
  model: string;
  tokens: number;
  pricedTokens: number;
  costUsd: number;
  driver: string;
}

export interface ClaudeIndexedUsage {
  turn?: ClaudeTurnBoundary;
  portableOwner?: string;
  message: string;
  request?: string;
  session?: string;
  portableSession?: string;
  observedAt: string;
  model?: string;
  project?: string;
  branch?: ClaudeBranchIdentity;
  workflow?: { run: string; agent: string };
  outputContent?: ClaudeOutputContent;
  tokens: readonly [freshInput: number, cacheRead: number, output: number, cacheWrite5m: number,
    cacheWrite1h: number, cacheWriteUnknown: number];
}

export type ClaudeOutputContent = readonly [assistantText: number, thinking: number, toolCalls: number, skills: number];

export interface ClaudeIndexedInput {
  event: string;
  observedAt: string;
  tokens: readonly [prompts: number, toolResults: number];
}

export interface ClaudeContentBucket {
  prompts: number;
  toolResults: number;
  assistantText: number;
  thinking: number;
  toolCalls: number;
  skills: number;
  billedInput: number;
  billedOutput: number;
}

export interface ClaudeContentAttribution {
  buckets: Readonly<Record<string, ClaudeContentBucket>>;
  calibrated: boolean;
  totalTokens: number;
  categories: Omit<ClaudeContentBucket, 'billedInput' | 'billedOutput'> & { frameworkOverhead: number };
}

export interface ClaudeProjectAttribution {
  folderLabel: string;
  repository?: { handle: string; label: string; portableKey?: string };
}

export interface ClaudeBranchIdentity {
  handle: string;
  label: string;
}

export interface ClaudeAttributedUsage {
  handle: string;
  firstActiveAt: string;
  lastActiveAt: string;
  turns: number;
  tokens: number;
  pricedTokens: number;
  costUsd: number;
}

export interface ClaudeBranchUsage extends ClaudeAttributedUsage {
  label: string;
  projectLabel: string;
}

export interface ClaudeWorkflowUsage extends ClaudeAttributedUsage {
  agents: readonly ClaudeAttributedUsage[];
}

export interface CodexRolloutFingerprint {
  offset: number;
  chain?: string;
  digest?: string;
}

export interface CodexProjectIdentity {
  handle: string;
  folderLabel: string;
  repository?: { handle: string; label: string; portableKey?: string };
}

export interface CodexAnalyticsResume {
  context?: { model?: string; effort?: string; turnId?: string };
  recentReplayKeys?: readonly string[];
  countedTurn?: string;
  lineage?: CodexRolloutLineage;
  structure?: CodexStructureResume;
  pricingInputs?: true;
  project?: CodexProjectIdentity;
  projectAttribution?: true;
  portableAttribution?: true;
}

export type AnalyticsSessionRole = 'root' | 'subagent' | 'approval-reviewer' | 'unknown';

export interface CodexStructureResume {
  patchSeen?: true;
  recentCallKeys?: readonly string[];
  lastActiveAt?: string;
}

export interface CodexHistoryProof {
  count: number;
  digest: string;
}

export interface CodexRolloutLineage {
  portableOwner?: string;
  inspected?: true;
  session?: string;
  portableSession?: string;
  startedAt?: string;
  role?: AnalyticsSessionRole;
  parent?: string;
  history?: CodexHistoryProof;
  fork?: { parent: string; inherited?: CodexHistoryProof; closed?: true };
}

export interface CodexLineageProofs {
  byteOffset: number;
  discardingLine?: true;
  history?: CodexHistoryProof;
  found: Record<string, string>;
}

export interface AnalyticsPreferences {
  schemaVersion: 1;
  timeZone: string;                   // 'local' or IANA timezone (e.g. 'Europe/Helsinki')
  displayCurrency: 'USD' | 'EUR' | 'GBP' | 'JPY' | 'CAD' | 'AUD' | 'CHF' | 'CNY' | 'INR';
  costDecimals: 2 | 3 | 4;
  compactNumbers: boolean;
  claudePricingBackend: 'anthropic' | 'bedrock';
  projectGrouping: 'repo' | 'folder' | 'flat';
  enableContentAnalysis: boolean;
  calibrateContentFigures: boolean;
  showEfficiency: boolean;
  showInsights: boolean;
  showUsageDiagnostics: boolean;
  showCostliestTurns: boolean;
  showWeeklyEquivalentValue: boolean;
  enableAchievements: boolean;
  autoRefreshExplorer: boolean;
  customModelPricingJson: string;     // Exact model ID match first, then prefix '*' wildcard; never applied in Exact mode
  advice: {
    enabled: boolean;                 // Default false; VS Code-only (API key in SecretStorage; CLI runs local insights only)
    provider: 'anthropic' | 'openai-compatible';
    model: string;
    baseUrl?: string;                 // Optional custom endpoint for openai-compatible
    maxTokens: number;                // Bounded output cap (default 1024)
  };
}

export type AnalyticsPreferencesPatch = Partial<Omit<AnalyticsPreferences, 'advice' | 'schemaVersion'>> & {
  advice?: Partial<AnalyticsPreferences['advice']>;
};

export type ExportScale = 'quantile' | 'log' | 'linear';
export type ExportPalette = 'ocean' | 'amber' | 'violet';
export type ExportTheme = 'dark' | 'light';

export interface ExportOptions {
  kind: 'activity-heatmap' | 'amount-heatmap' | 'share-card' | 'summary-table';
  format: 'svg' | 'md' | 'csv' | 'json';
  provider: Provider | 'compare';
  period: 'today' | '7d' | '30d' | 'all';
  previewId?: string;                 // Immutable preview seal verified before writing/publishing
  rangeDays?: 30 | 90 | 365;
  sections?: readonly ('tokens' | 'cost' | 'coverage')[];
  scale?: ExportScale;
  palette?: ExportPalette;
  theme?: ExportTheme;
  timeZone?: string;
  currency?: AnalyticsPreferences['displayCurrency'];
  costDecimals?: AnalyticsPreferences['costDecimals'];
}

export interface AdviceRecommendation {
  id: string;
  title: string;
  category: 'cache' | 'model-effort' | 'workflow' | 'context' | 'tool-use';
  summary: string;
  estimatedImpact?: string;
  evidenceMetrics: Record<string, number | string>; // Numeric/enum metrics only — zero raw prompts/paths
}

export interface AnalyticsCapabilities {
  tokens: boolean;
  costs: boolean;
  sessions: boolean;
  projects: boolean;
  content: boolean;
  branches: boolean;
  quotaHistory: boolean;
}

export interface IndexingProgress {
  state: 'indexing' | 'complete' | 'cancelled';
  filesCompleted: number;
  filesTotal: number;
  bytesRead: number;
}

export interface HookSessionActivity {
  key: string;
  parentKey?: string;
  project: string;
  observations: readonly number[];
  turnStarts: readonly number[];
}

export interface ProviderAnalyticsSnapshot {
  hookSessions?: readonly HookSessionActivity[];
  claudeTurns?: readonly ClaudeTurnSummary[];
  provider: Provider;
  capabilities: AnalyticsCapabilities;
  updatedAt?: string;
  // Degraded providers can supply activity counts without creating token or cost buckets.
  activity?: { sessions: number; turns?: number };
  quotaHistory?: { kind: 'copilot-premium'; series: readonly (readonly CopilotPremiumObservation[])[] };
  buckets?: Readonly<Record<string, UtcBucketAggregate>>;
  apiEquivalentCost?: ApiEquivalentCost;
  sessionRows?: readonly SessionAnalyticsRow[];
  branchRows?: readonly ClaudeBranchUsage[];
  workflowRows?: readonly ClaudeWorkflowUsage[];
  contentAttribution?: ClaudeContentAttribution;
  antigravityPoolUsage?: Readonly<Record<AntigravityQuotaPool, Readonly<Record<string, UtcBucketAggregate>>>>;
}

export interface ApiEquivalentCost {
  usd: number;
  pricedTokens: number;
  totalTokens: number;
  pricingCoverage: number;
}

export interface WeeklyEquivalentPeriod {
  startsAt: string;
  endsAt: string;
  alignment: 'quota-reset' | 'monday-utc';
  pool?: AntigravityQuotaPool;
  usedCost: ApiEquivalentCost;
  boundaryApproximate: boolean;
  allowance:
    | { status: 'usage-only' | 'overage-excluded' }
    | { status: 'estimated'; totalUsd: number; unusedUsd: number; evidenceCount: number };
}

export type WeeklyEquivalentValue =
  | { provider: Provider; status: 'unavailable'; reason: 'unsupported-provider' | 'unverified-account' }
  | { provider: IndexedAnalyticsProvider; status: 'available'; scope: 'home' | 'verified-account';
    periods: readonly WeeklyEquivalentPeriod[] };

export type CopilotPremiumObservation = Extract<CopilotQuotaSnapshot, { status: 'available' }>['premium'] & {
  observedAt: string;
  usedPercent: number;
  resetsAt: string | null;
};

export interface SessionDisplayMetadata {
  title?: string;
  role?: 'root' | 'subagent';
}

export interface SessionAnalyticsRow {
  checkpoints?: number;
  portableOwner?: string;
  sessionKey: string;
  portableSessionDigest?: string;
  role: AnalyticsSessionRole;
  parentSessionKey?: string;
  startedAt: string;
  lastActiveAt: string;
  usage: UtcBucketAggregate;
  usageByUtcBucket?: Record<string, UtcBucketAggregate>;
}

export interface CompareAnalyticsSnapshot {
  providers: readonly ProviderAnalyticsSnapshot[];
}

export interface AnalyticsCalendarDay {
  day: string;
  usage: UtcBucketAggregate;
  approximate: boolean;
  hourlyAvailable: boolean;
}

export interface AnalyticsDayDetail extends AnalyticsCalendarDay {
  hours?: readonly { hour: number; usage: UtcBucketAggregate }[];
}

export interface AnalyticsCalendarMonth {
  month: string;
  usage: UtcBucketAggregate;
  approximate: boolean;
}

export type AnalyticsTimelinePeriod = 'today' | '7d' | '30d' | 'all';

export type AnalyticsTimelineProjection = { timeZone: string; asOfDay: string } & (
  | { period: 'today'; day: AnalyticsDayDetail }
  | { period: '7d' | '30d'; days: readonly AnalyticsCalendarDay[] }
  | { period: 'all'; months: readonly AnalyticsCalendarMonth[] }
);

export interface LocalDataInventoryEntry {
  category: 'index' | 'preferences' | 'pricing' | 'salt' | 'quarantine' | 'advice' | 'milestones' | 'imported';
  location: 'agentdeck-analytics';
  schemaVersion?: number;
  fileModifiedRange?: { oldest: string; newest: string };
  bytes: number;
  count: number;
  provider?: IndexedAnalyticsProvider;
  network: 'none' | 'manual-pricing-refresh';
}
