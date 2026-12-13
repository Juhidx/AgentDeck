import { emptyUsageBucket, mergeUsageBucket } from './analytics-buckets';
import { AnalyticsTimeline } from './analytics-timeline';
import type {
  AdviceRecommendation, AnalyticsPreferences, AnalyticsSessionRole, AnalyticsTimelinePeriod,
  ClaudeContentAttribution, ProviderAnalyticsSnapshot, SessionAnalyticsRow, UtcBucketAggregate,
} from './analytics';
import type { Provider } from './providers';

export type InsightSeverity = 'info' | 'opportunity' | 'high';

export interface UsageInsightCard {
  id: string;
  rule: string;
  title: string;
  category: AdviceRecommendation['category'];
  severity: InsightSeverity;
  summary: string;
  evidence: Record<string, number | string>;
  constraintPrompt?: string;
}

export interface ClaudeEfficiencyMetrics {
  costPerMessageUsd: number;
  tokensPerMessage: number;
  realizedCacheSavingsUsd: number;
  empiricalCacheWarmthMinutes: number | null;
  cacheHitRatio: number;
}

export interface ClaudeTodayAttributionItem {
  label: string;
  tokens: number;
  sharePercent: number;
}

export interface ClaudeCostliestTurnRow {
  sessionKey: string;
  lastActiveAt: string;
  model: string;
  turns: number;
  tokens: number;
  costUsd: number;
  driver: string;
}

export interface ClosedDayModelDelta {
  model: string;
  latestDay: string;
  previousDay: string;
  latestTokens: number;
  previousTokens: number;
  deltaPercent: number | null;
}

export interface RoleUsageShare {
  role: AnalyticsSessionRole;
  sessions: number;
  tokens: number;
  turns: number;
  sharePercent: number;
}

export interface UsageDiagnosticsSummary {
  elapsedHourOutputTokensPerHour: number | null;
  activeHours: number;
  closedDayDeltas: readonly ClosedDayModelDelta[];
  roleShares: readonly RoleUsageShare[];
}

export interface AntigravityEfficiencySummary {
  sessions: number;
  turns: number;
  cacheHitRatio: number;
  byEffort: readonly { effort: string; tokens: number; turns: number; sharePercent: number }[];
  byRole: readonly RoleUsageShare[];
}

export interface ProviderInsightsReport {
  provider: Provider;
  period: AnalyticsTimelinePeriod;
  timeZone: string;
  rules: readonly UsageInsightCard[];
  claudeEfficiency?: ClaudeEfficiencyMetrics;
  claudeTodayAttribution?: readonly ClaudeTodayAttributionItem[];
  claudeCostliestTurns?: readonly ClaudeCostliestTurnRow[];
  contentAttribution?: ClaudeContentAttribution;
  antigravitySummary?: AntigravityEfficiencySummary;
  diagnostics?: UsageDiagnosticsSummary;
}

export type AdviceFeedbackVerdict = 'helpful' | 'not-helpful' | 'applied' | 'snooze';

export interface AdviceFeedbackEntry {
  adviceId: string;
  provider: Provider;
  category: AdviceRecommendation['category'];
  verdict: AdviceFeedbackVerdict;
  recordedAt: string;
  snoozeUntil?: string;
  baselineCostPerTurn?: number;
  baselineCacheHitRatio?: number;
}

export interface AdviceFeedbackSummary {
  entries: readonly AdviceFeedbackEntry[];
  appliedCount: number;
  helpfulCount: number;
  snoozedIds: readonly string[];
  comparableDelta?: {
    metric: string;
    before: number;
    after: number;
    changePercent: number;
  };
}

export type ResolvedInsightsPreferences = Pick<
  AnalyticsPreferences,
  'enableContentAnalysis' | 'calibrateContentFigures' | 'showEfficiency' | 'showInsights' | 'showUsageDiagnostics' | 'showCostliestTurns'
>;

export interface InsightsProjectionOptions {
  period?: AnalyticsTimelinePeriod;
  timeZone?: string;
  now?: number;
  preferences?: ResolvedInsightsPreferences;
}

export interface ProviderInsightsContext {
  readonly snapshot: ProviderAnalyticsSnapshot;
  readonly timeline: AnalyticsTimeline;
  readonly usage: UtcBucketAggregate;
  readonly sessions: readonly SessionAnalyticsRow[];
  readonly period: AnalyticsTimelinePeriod;
  readonly timeZone: string;
  readonly preferences: ResolvedInsightsPreferences;
  readonly diagnostics?: UsageDiagnosticsSummary;
}

/**
 * Provider-specific deterministic insights builder registered in `ProviderInsightsRegistry`.
 */
export interface ProviderInsightsBuilder {
  readonly provider: Provider;
  build(context: ProviderInsightsContext): ProviderInsightsReport;
}

export class CodexInsightsBuilder implements ProviderInsightsBuilder {
  readonly provider = 'codex' as const;

  build({ period, timeZone, usage, sessions, preferences, diagnostics }: ProviderInsightsContext): ProviderInsightsReport {
    const rules = preferences.showInsights ? buildCodexRules(usage, sessions) : [];
    return { provider: 'codex', period, timeZone, rules, ...(diagnostics && { diagnostics }) };
  }
}

export class ClaudeInsightsBuilder implements ProviderInsightsBuilder {
  readonly provider = 'claude' as const;

  build({ snapshot, timeline, usage, sessions, period, timeZone, preferences, diagnostics }: ProviderInsightsContext): ProviderInsightsReport {
    const claudeEfficiency = preferences.showEfficiency ? buildClaudeEfficiency(usage) : undefined;
    const claudeTodayAttribution = buildClaudeTodayAttribution(timeline, snapshot.contentAttribution);
    const rules = preferences.showInsights ? buildClaudeExperimentalInsights(timeline, usage, sessions, snapshot.contentAttribution) : [];
    const claudeCostliestTurns = preferences.showCostliestTurns ? buildClaudeCostliestTurns(sessions) : undefined;
    return {
      provider: 'claude',
      period,
      timeZone,
      rules,
      ...(claudeEfficiency && { claudeEfficiency }),
      ...(claudeTodayAttribution.length > 0 && { claudeTodayAttribution }),
      ...(claudeCostliestTurns && claudeCostliestTurns.length > 0 && { claudeCostliestTurns }),
      ...(snapshot.contentAttribution && { contentAttribution: snapshot.contentAttribution }),
      ...(diagnostics && { diagnostics }),
    };
  }
}

export class AntigravityInsightsBuilder implements ProviderInsightsBuilder {
  readonly provider = 'antigravity' as const;

  build({ period, timeZone, usage, sessions, preferences, diagnostics }: ProviderInsightsContext): ProviderInsightsReport {
    const antigravitySummary = buildAntigravitySummary(usage, sessions);
    const rules = preferences.showInsights ? buildAntigravityRules(antigravitySummary, usage) : [];
    return {
      provider: 'antigravity',
      period,
      timeZone,
      rules,
      antigravitySummary,
      ...(diagnostics && { diagnostics }),
    };
  }
}

/**
 * Strategy registry mapping providers to deterministic local insight builders.
 */
export class ProviderInsightsRegistry {
  private readonly builders = new Map<Provider, ProviderInsightsBuilder>();

  constructor(builders: Iterable<ProviderInsightsBuilder> = []) {
    for (const builder of builders) this.register(builder);
  }

  register(builder: ProviderInsightsBuilder): this {
    this.builders.set(builder.provider, builder);
    return this;
  }

  find(provider: Provider): ProviderInsightsBuilder | undefined {
    return this.builders.get(provider);
  }

  build(context: ProviderInsightsContext): ProviderInsightsReport {
    const builder = this.builders.get(context.snapshot.provider);
    if (builder) return builder.build(context);
    return {
      provider: context.snapshot.provider,
      period: context.period,
      timeZone: context.timeZone,
      rules: [],
      ...(context.diagnostics && { diagnostics: context.diagnostics }),
    };
  }
}

export function createDefaultProviderInsightsRegistry(): ProviderInsightsRegistry {
  return new ProviderInsightsRegistry([
    new CodexInsightsBuilder(),
    new ClaudeInsightsBuilder(),
    new AntigravityInsightsBuilder(),
  ]);
}

const defaultProviderInsightsRegistry = createDefaultProviderInsightsRegistry();

const pct = (part: number, total: number): number => total > 0 ? Math.round((part / total) * 1000) / 10 : 0;
const round2 = (value: number): number => Math.round(value * 100) / 100;
const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

export function buildProviderInsights(
  snapshot: ProviderAnalyticsSnapshot,
  options: InsightsProjectionOptions = {},
  registry: ProviderInsightsRegistry = defaultProviderInsightsRegistry,
): ProviderInsightsReport {
  const period = options.period ?? '30d';
  const timeZone = options.timeZone ?? 'local';
  const now = options.now ?? Date.now();
  const preferences: ResolvedInsightsPreferences = options.preferences ?? {
    enableContentAnalysis: Boolean(snapshot.contentAttribution),
    calibrateContentFigures: Boolean(snapshot.contentAttribution?.calibrated),
    showEfficiency: true,
    showInsights: true,
    showUsageDiagnostics: true,
    showCostliestTurns: true,
  };

  if (!snapshot.buckets || !snapshot.capabilities.tokens) {
    return { provider: snapshot.provider, period, timeZone, rules: [] };
  }

  const timeline = new AnalyticsTimeline(snapshot.buckets, { timeZone, now });
  const days = timeline.days(period);
  const usage = sumUsage(days.map(day => day.usage));
  const sessions = (snapshot.sessionRows ?? []).filter(row => timeline.includes(Date.parse(row.lastActiveAt), period));
  const diagnostics = preferences.showUsageDiagnostics ? buildDiagnostics(timeline, usage, sessions) : undefined;

  return registry.build({
    snapshot,
    timeline,
    usage,
    sessions,
    period,
    timeZone,
    preferences,
    ...(diagnostics && { diagnostics }),
  });
}

function sumUsage(buckets: readonly UtcBucketAggregate[]): UtcBucketAggregate {
  const total = emptyUsageBucket();
  for (const bucket of buckets) mergeUsageBucket(total, bucket);
  return total;
}

function buildCodexRules(usage: UtcBucketAggregate, sessions: readonly SessionAnalyticsRow[]): UsageInsightCard[] {
  const rules: UsageInsightCard[] = [];
  const totalSessionTokens = sessions.reduce((sum, row) => sum + row.usage.totalTokens, 0);

  // 1. multi-agent-share
  const subagents = sessions.filter(row => row.role === 'subagent');
  const subagentTokens = subagents.reduce((sum, row) => sum + row.usage.totalTokens, 0);
  const subagentShare = pct(subagentTokens, totalSessionTokens || usage.totalTokens);
  if (subagents.length > 0) {
    rules.push({
      id: 'codex:multi-agent-share',
      rule: 'multi-agent-share',
      title: `Multi-Agent Subagent Share (${subagentShare}%)`,
      category: 'workflow',
      severity: subagentShare >= 35 ? 'high' : subagentShare >= 15 ? 'opportunity' : 'info',
      summary: `${subagents.length} subagent session${subagents.length === 1 ? '' : 's'} accounted for ${subagentShare}% of indexed tokens.`,
      evidence: { subagentSessions: subagents.length, subagentShare: `${subagentShare}%`, subagentTokens },
      constraintPrompt: 'Limit parallel subagents to 2 focused read-only tasks and summarize findings under 300 words before spawning follow-ups.',
    });
  }

  // 2. effort-comparison
  const effortTotals = new Map<string, { tokens: number; turns: number; costUsd: number }>();
  for (const entry of Object.values(usage.byModel)) {
    const effort = entry.effort ?? 'default';
    const current = effortTotals.get(effort) ?? { tokens: 0, turns: 0, costUsd: 0 };
    current.tokens += entry.tokens;
    current.turns += entry.turns;
    current.costUsd += entry.costUsd;
    effortTotals.set(effort, current);
  }
  const highEffortTokens = [...effortTotals.entries()]
    .filter(([effort]) => effort === 'high' || effort === 'xhigh')
    .reduce((sum, [, stats]) => sum + stats.tokens, 0);
  const highEffortShare = pct(highEffortTokens, usage.totalTokens);
  const reasoningShare = pct(usage.reasoningTokens ?? 0, usage.outputTokens);
  if (effortTotals.size > 0 && (highEffortTokens > 0 || (usage.reasoningTokens ?? 0) > 0)) {
    rules.push({
      id: 'codex:effort-comparison',
      rule: 'effort-comparison',
      title: `Reasoning Effort Mix (${highEffortShare}% high/xhigh)`,
      category: 'model-effort',
      severity: highEffortShare >= 50 || reasoningShare >= 60 ? 'high' : highEffortShare >= 25 ? 'opportunity' : 'info',
      summary: `High/xhigh effort accounted for ${highEffortShare}% of tokens; reasoning tokens were ${reasoningShare}% of output.`,
      evidence: {
        highEffortShare: `${highEffortShare}%`,
        reasoningShare: `${reasoningShare}%`,
        effortLevels: effortTotals.size,
      },
      constraintPrompt: 'Use medium reasoning effort for routine edits and reserve high/xhigh reasoning for architecture, debugging, or review passes.',
    });
  }

  // 3. post-patch-tool-intensity
  const patchCalls = usage.patchCalls ?? 0;
  const postPatchToolCalls = usage.postPatchToolCalls ?? 0;
  const toolCalls = usage.toolCalls ?? 0;
  const postPatchPerPatch = patchCalls > 0 ? round2(postPatchToolCalls / patchCalls) : 0;
  if (patchCalls > 0 && postPatchToolCalls > 0) {
    rules.push({
      id: 'codex:post-patch-tool-intensity',
      rule: 'post-patch-tool-intensity',
      title: `Post-Patch Tool Intensity (${postPatchPerPatch} calls/patch)`,
      category: 'tool-use',
      severity: postPatchPerPatch >= 6 ? 'high' : postPatchPerPatch >= 3 ? 'opportunity' : 'info',
      summary: `Recorded ${postPatchToolCalls} tool calls after patches across ${patchCalls} patch calls (${toolCalls} total tool calls).`,
      evidence: { patchCalls, postPatchToolCalls, callsPerPatch: postPatchPerPatch, totalToolCalls: toolCalls },
      constraintPrompt: 'Batch related edits into a single patch before running targeted verification commands rather than re-running full suites after every small edit.',
    });
  }

  // 4. cache-context
  const cacheHitRatio = pct(usage.cacheReadTokens, usage.inputTokens);
  const compactions = usage.compactions ?? 0;
  if (usage.inputTokens > 0) {
    rules.push({
      id: 'codex:cache-context',
      rule: 'cache-context',
      title: `Cache & Context Reuse (${cacheHitRatio}% cache hit)`,
      category: 'cache',
      severity: cacheHitRatio < 50 || compactions >= 5 ? 'high' : cacheHitRatio < 75 ? 'opportunity' : 'info',
      summary: `Cache reads covered ${cacheHitRatio}% of input tokens with ${compactions} recorded context compaction${compactions === 1 ? '' : 's'}.`,
      evidence: { cacheHitRatio: `${cacheHitRatio}%`, compactions, cacheReadTokens: usage.cacheReadTokens },
      constraintPrompt: 'Keep stable repository instructions at the top of the prompt and start a fresh thread when switching unrelated tasks to reduce context compaction.',
    });
  }

  // 5. approval-reviewer-share
  const reviewers = sessions.filter(row => row.role === 'approval-reviewer');
  const reviewerTokens = reviewers.reduce((sum, row) => sum + row.usage.totalTokens, 0);
  const reviewerShare = pct(reviewerTokens, totalSessionTokens || usage.totalTokens);
  if (reviewers.length > 0) {
    rules.push({
      id: 'codex:approval-reviewer-share',
      rule: 'approval-reviewer-share',
      title: `Approval-Reviewer Share (${reviewerShare}%)`,
      category: 'workflow',
      severity: reviewerShare >= 20 ? 'high' : reviewerShare >= 10 ? 'opportunity' : 'info',
      summary: `${reviewers.length} approval-reviewer session${reviewers.length === 1 ? '' : 's'} used ${reviewerShare}% of indexed tokens.`,
      evidence: { reviewerSessions: reviewers.length, reviewerShare: `${reviewerShare}%`, reviewerTokens },
      constraintPrompt: 'Pre-approve narrow read-only workspace commands and keep diffs scoped so approval-reviewer passes stay brief.',
    });
  }

  return rules;
}

function estimateClaudeCacheEconomics(usage: UtcBucketAggregate): { realizedCacheSavingsUsd: number; cacheWriteCostUsd: number } {
  const weightedInputEquivalent = (
    fresh: number,
    read: number,
    write5m: number,
    write1h: number,
    writeUnknown: number,
    output: number,
  ) => fresh + 0.1 * read + 1.25 * (write5m + writeUnknown) + 2.0 * write1h + 5.0 * output;

  const pricedModels = Object.values(usage.byModel).filter(entry => entry.costUsd > 0);
  if (pricedModels.length > 0 && pricedModels.every(entry => Boolean(entry.pricingTokens))) {
    let savings = 0;
    let writeCost = 0;
    for (const entry of pricedModels) {
      const pt = entry.pricingTokens!;
      const write5m = pt.cacheWrite5m ?? 0;
      const write1h = pt.cacheWrite1h ?? 0;
      const eq = weightedInputEquivalent(pt.freshInput, pt.cacheRead, write5m, write1h, 0, pt.output);
      if (eq <= 0) continue;
      const freshRate = entry.costUsd / eq;
      savings += pt.cacheRead * freshRate * 0.9;
      writeCost += (1.25 * write5m + 2.0 * write1h) * freshRate;
    }
    return { realizedCacheSavingsUsd: round2(savings), cacheWriteCostUsd: round2(writeCost) };
  }

  const write5m = usage.cacheWrite5mTokens ?? 0;
  const write1h = usage.cacheWrite1hTokens ?? 0;
  const writeUnknown = usage.cacheWriteUnknownTokens ?? 0;
  const eq = weightedInputEquivalent(usage.inputTokens, usage.cacheReadTokens, write5m, write1h, writeUnknown, usage.outputTokens);
  if (eq <= 0 || usage.costUsd <= 0) {
    return { realizedCacheSavingsUsd: 0, cacheWriteCostUsd: 0 };
  }
  const freshRate = usage.costUsd / eq;
  return {
    realizedCacheSavingsUsd: round2(usage.cacheReadTokens * freshRate * 0.9),
    cacheWriteCostUsd: round2((1.25 * (write5m + writeUnknown) + 2.0 * write1h) * freshRate),
  };
}

function buildClaudeEfficiency(usage: UtcBucketAggregate): ClaudeEfficiencyMetrics {
  const turns = Math.max(usage.turns, 0);
  const totalInput = usage.inputTokens + usage.cacheReadTokens +
    (usage.cacheWrite5mTokens ?? 0) + (usage.cacheWrite1hTokens ?? 0) + (usage.cacheWriteUnknownTokens ?? 0);
  const cacheHitRatio = pct(usage.cacheReadTokens, totalInput);
  // Realized cache savings: cache reads are priced at 0.1x of fresh input (saving 0.9x of the fresh input rate).
  const { realizedCacheSavingsUsd } = estimateClaudeCacheEconomics(usage);
  const write5m = usage.cacheWrite5mTokens ?? 0;
  const write1h = usage.cacheWrite1hTokens ?? 0;
  let empiricalCacheWarmthMinutes: number | null = null;
  if (write5m + write1h > 0) {
    const weighted = (write5m * 5 + write1h * 60) / (write5m + write1h);
    empiricalCacheWarmthMinutes = round2(weighted);
  } else if (usage.cacheReadTokens > 0) {
    empiricalCacheWarmthMinutes = 5;
  }
  return {
    costPerMessageUsd: turns > 0 ? round4(usage.costUsd / turns) : 0,
    tokensPerMessage: turns > 0 ? Math.round(usage.totalTokens / turns) : 0,
    realizedCacheSavingsUsd,
    empiricalCacheWarmthMinutes,
    cacheHitRatio,
  };
}

function buildClaudeTodayAttribution(
  timeline: AnalyticsTimeline,
  content?: ClaudeContentAttribution,
): ClaudeTodayAttributionItem[] {
  const today = timeline.day(timeline.asOfDay).usage;
  const items: ClaudeTodayAttributionItem[] = [];
  if (today.totalTokens > 0) {
    const projectEntries = Object.values(today.byProjectHandle ?? {});
    if (projectEntries.length > 0) {
      for (const entry of projectEntries) {
        const share = pct(entry.tokens, today.totalTokens);
        if (share >= 5) items.push({ label: entry.label, tokens: entry.tokens, sharePercent: share });
      }
    } else {
      for (const [model, entry] of Object.entries(today.byModel)) {
        const share = pct(entry.tokens, today.totalTokens);
        if (share >= 5) items.push({ label: model, tokens: entry.tokens, sharePercent: share });
      }
    }
  } else if (content && content.totalTokens > 0) {
    const labels: readonly [string, number][] = [
      ['Tool Results', content.categories.toolResults],
      ['User Prompts', content.categories.prompts],
      ['Assistant Text', content.categories.assistantText],
      ['Thinking', content.categories.thinking],
      ['Tool Calls', content.categories.toolCalls],
      ['Skills', content.categories.skills],
      ['Framework Overhead', content.categories.frameworkOverhead],
    ];
    for (const [label, tokens] of labels) {
      const share = pct(tokens, content.totalTokens);
      if (share >= 5) items.push({ label, tokens, sharePercent: share });
    }
  }
  return items.sort((left, right) => right.tokens - left.tokens || left.label.localeCompare(right.label));
}

function buildClaudeExperimentalInsights(
  timeline: AnalyticsTimeline,
  usage: UtcBucketAggregate,
  sessions: readonly SessionAnalyticsRow[],
  content?: ClaudeContentAttribution,
): UsageInsightCard[] {
  const cards: UsageInsightCard[] = [];
  const cacheWrites = (usage.cacheWrite5mTokens ?? 0) + (usage.cacheWrite1hTokens ?? 0) + (usage.cacheWriteUnknownTokens ?? 0);
  const totalInput = usage.inputTokens + usage.cacheReadTokens + cacheWrites;

  // 1. Cache-churn bill
  if (cacheWrites > 0) {
    const churnShare = pct(cacheWrites, totalInput);
    const { cacheWriteCostUsd: estChurnUsd } = estimateClaudeCacheEconomics(usage);
    cards.push({
      id: 'claude:cache-churn-bill',
      rule: 'cache-churn-bill',
      title: `Cache-Churn Bill ($${estChurnUsd.toFixed(2)} est.)`,
      category: 'cache',
      severity: churnShare >= 25 ? 'high' : churnShare >= 12 ? 'opportunity' : 'info',
      summary: `Cache writes represented ${churnShare}% of input volume (${cacheWrites.toLocaleString('en-US')} tokens).`,
      evidence: { cacheWriteTokens: cacheWrites, cacheWriteShare: `${churnShare}%`, estimatedUsd: estChurnUsd },
    });
  }

  // 2. Cache warmth by model
  const modelWarmth = Object.entries(usage.byModel)
    .map(([model, entry]) => {
      const read = entry.pricingTokens?.cacheRead ?? 0;
      const fresh = entry.pricingTokens?.freshInput ?? 0;
      const write = (entry.pricingTokens?.cacheWrite5m ?? 0) + (entry.pricingTokens?.cacheWrite1h ?? 0);
      const denom = read + fresh + write;
      return { model, hitRatio: pct(read, denom), denom };
    })
    .filter(entry => entry.denom > 0)
    .sort((left, right) => left.hitRatio - right.hitRatio);
  const coldest = modelWarmth[0];
  if (coldest) {
    cards.push({
      id: 'claude:cache-warmth-by-model',
      rule: 'cache-warmth-by-model',
      title: `Cache Warmth by Model (${coldest.model}: ${coldest.hitRatio}%)`,
      category: 'cache',
      severity: coldest.hitRatio < 50 ? 'opportunity' : 'info',
      summary: `Lowest cache hit ratio was ${coldest.hitRatio}% on ${coldest.model} across ${modelWarmth.length} model${modelWarmth.length === 1 ? '' : 's'}.`,
      evidence: { coldestModel: coldest.model, hitRatio: `${coldest.hitRatio}%`, modelsMeasured: modelWarmth.length },
    });
  }

  // 3. Big one-shot turns (>4k tokens/turn)
  const bigSessions = sessions.filter(row => row.usage.turns > 0 && (row.usage.totalTokens / row.usage.turns) > 4_000);
  if (bigSessions.length > 0) {
    const maxAvg = Math.max(...bigSessions.map(row => Math.round(row.usage.totalTokens / row.usage.turns)));
    cards.push({
      id: 'claude:big-oneshot-turns',
      rule: 'big-oneshot-turns',
      title: `Big One-Shot Turns (>4k: ${bigSessions.length} session${bigSessions.length === 1 ? '' : 's'})`,
      category: 'context',
      severity: bigSessions.length >= 3 ? 'opportunity' : 'info',
      summary: `${bigSessions.length} session${bigSessions.length === 1 ? '' : 's'} averaged over 4,000 tokens per turn (peak ${maxAvg.toLocaleString('en-US')} tokens/turn).`,
      evidence: { sessionsOver4k: bigSessions.length, peakTokensPerTurn: maxAvg },
    });
  }

  // 4. 24h active hours
  const todayDetail = timeline.day(timeline.asOfDay);
  if (todayDetail.hours) {
    const activeHours = todayDetail.hours.filter(slot => slot.usage.totalTokens > 0);
    const peak = [...activeHours].sort((left, right) => right.usage.totalTokens - left.usage.totalTokens)[0];
    if (peak) {
      const windowLabel = `${String(peak.hour).padStart(2, '0')}:00–${String((peak.hour + 1) % 24).padStart(2, '0')}:00`;
      cards.push({
        id: 'claude:active-hours-24h',
        rule: 'active-hours-24h',
        title: `24h Active Window (Peak ${windowLabel})`,
        category: 'workflow',
        severity: 'info',
        summary: `Active across ${activeHours.length} hour${activeHours.length === 1 ? '' : 's'} today; peak volume occurred in ${windowLabel}.`,
        evidence: { activeHoursToday: activeHours.length, peakWindow: windowLabel, peakTokens: peak.usage.totalTokens },
      });
    }
  }

  // 5. Skill ROI
  if (content && content.categories.skills > 0) {
    const skillShare = pct(content.categories.skills, content.totalTokens);
    cards.push({
      id: 'claude:skill-roi',
      rule: 'skill-roi',
      title: `Skill ROI (${skillShare}% of attributed tokens)`,
      category: 'tool-use',
      severity: 'info',
      summary: `Skill invocations accounted for ${content.categories.skills.toLocaleString('en-US')} tokens (${skillShare}% of attributed content).`,
      evidence: { skillTokens: content.categories.skills, skillShare: `${skillShare}%` },
    });
  }

  return cards;
}

function buildClaudeCostliestTurns(sessions: readonly SessionAnalyticsRow[]): ClaudeCostliestTurnRow[] {
  return [...sessions]
    .filter(row => row.usage.totalTokens > 0)
    .sort((left, right) => right.usage.costUsd - left.usage.costUsd || right.usage.totalTokens - left.usage.totalTokens)
    .slice(0, 8)
    .map(row => {
      const topModel = Object.entries(row.usage.byModel)
        .sort((left, right) => right[1].tokens - left[1].tokens)[0]?.[0] ?? 'unknown';
      const writes = (row.usage.cacheWrite5mTokens ?? 0) + (row.usage.cacheWrite1hTokens ?? 0) + (row.usage.cacheWriteUnknownTokens ?? 0);
      const drivers: readonly [string, number][] = [
        ['Cache writes', writes],
        ['Output tokens', row.usage.outputTokens],
        ['Fresh input', row.usage.inputTokens],
        ['Cache reads', row.usage.cacheReadTokens],
      ];
      const driver = [...drivers].sort((left, right) => right[1] - left[1])[0]?.[0] ?? 'Fresh input';
      return {
        sessionKey: row.sessionKey,
        lastActiveAt: row.lastActiveAt,
        model: topModel,
        turns: row.usage.turns,
        tokens: row.usage.totalTokens,
        costUsd: row.usage.costUsd,
        driver,
      };
    });
}

function buildAntigravitySummary(usage: UtcBucketAggregate, sessions: readonly SessionAnalyticsRow[]): AntigravityEfficiencySummary {
  const inputTotal = usage.inputTokens + usage.cacheReadTokens;
  const cacheHitRatio = pct(usage.cacheReadTokens, inputTotal);
  const effortMap = new Map<string, { tokens: number; turns: number }>();
  for (const entry of Object.values(usage.byModel)) {
    const effort = entry.effort ?? 'standard';
    const current = effortMap.get(effort) ?? { tokens: 0, turns: 0 };
    current.tokens += entry.tokens;
    current.turns += entry.turns;
    effortMap.set(effort, current);
  }
  const byEffort = [...effortMap.entries()]
    .map(([effort, stats]) => ({ effort, tokens: stats.tokens, turns: stats.turns, sharePercent: pct(stats.tokens, usage.totalTokens) }))
    .sort((left, right) => right.tokens - left.tokens);
  const byRole = computeRoleShares(sessions);
  return { sessions: sessions.length, turns: usage.turns, cacheHitRatio, byEffort, byRole };
}

function buildAntigravityRules(summary: AntigravityEfficiencySummary, usage: UtcBucketAggregate): UsageInsightCard[] {
  const rules: UsageInsightCard[] = [];
  if (usage.totalTokens > 0) {
    rules.push({
      id: 'antigravity:cache-efficiency',
      rule: 'antigravity-cache-efficiency',
      title: `Antigravity Cache Reuse (${summary.cacheHitRatio}%)`,
      category: 'cache',
      severity: summary.cacheHitRatio < 50 ? 'opportunity' : 'info',
      summary: `Cache reads covered ${summary.cacheHitRatio}% of input across ${summary.sessions} session${summary.sessions === 1 ? '' : 's'} and ${summary.turns} turns.`,
      evidence: { cacheHitRatio: `${summary.cacheHitRatio}%`, sessions: summary.sessions, turns: summary.turns },
    });
  }
  const top = summary.byEffort[0];
  if (top) {
    rules.push({
      id: 'antigravity:effort-mix',
      rule: 'antigravity-effort-mix',
      title: `Primary Effort Tier (${top.effort}: ${top.sharePercent}%)`,
      category: 'model-effort',
      severity: 'info',
      summary: `Tier "${top.effort}" accounted for ${top.sharePercent}% of tokens across ${summary.byEffort.length} observed tier${summary.byEffort.length === 1 ? '' : 's'}.`,
      evidence: { topTier: top.effort, topShare: `${top.sharePercent}%`, tiersObserved: summary.byEffort.length },
    });
  }
  return rules;
}

function buildDiagnostics(
  timeline: AnalyticsTimeline,
  usage: UtcBucketAggregate,
  sessions: readonly SessionAnalyticsRow[],
): UsageDiagnosticsSummary {
  const today = timeline.day(timeline.asOfDay);
  const activeHours = today.hours ? today.hours.filter(slot => slot.usage.totalTokens > 0).length : 0;
  const elapsedHourOutputTokensPerHour = activeHours > 0 ? Math.round(today.usage.outputTokens / activeHours) : null;

  const recent = timeline.recentDays(30).filter(day => day.day < timeline.asOfDay && day.usage.totalTokens > 0);
  const closedDayDeltas: ClosedDayModelDelta[] = [];
  const latest = recent[recent.length - 1];
  const previous = recent[recent.length - 2];
  if (latest && previous) {
    const models = new Set([...Object.keys(latest.usage.byModel), ...Object.keys(previous.usage.byModel)]);
    for (const model of models) {
      const latestTokens = latest.usage.byModel[model]?.tokens ?? 0;
      const previousTokens = previous.usage.byModel[model]?.tokens ?? 0;
      const deltaPercent = previousTokens > 0 ? round2(((latestTokens - previousTokens) / previousTokens) * 100) : null;
      closedDayDeltas.push({
        model, latestDay: latest.day, previousDay: previous.day, latestTokens, previousTokens, deltaPercent,
      });
    }
    closedDayDeltas.sort((left, right) => right.latestTokens - left.latestTokens || left.model.localeCompare(right.model));
  }

  return {
    elapsedHourOutputTokensPerHour,
    activeHours,
    closedDayDeltas: closedDayDeltas.slice(0, 8),
    roleShares: computeRoleShares(sessions, usage.totalTokens),
  };
}

function computeRoleShares(sessions: readonly SessionAnalyticsRow[], fallbackTotal = 0): RoleUsageShare[] {
  const totals = new Map<AnalyticsSessionRole, { sessions: number; tokens: number; turns: number }>();
  let totalTokens = 0;
  for (const row of sessions) {
    const current = totals.get(row.role) ?? { sessions: 0, tokens: 0, turns: 0 };
    current.sessions++;
    current.tokens += row.usage.totalTokens;
    current.turns += row.usage.turns;
    totals.set(row.role, current);
    totalTokens += row.usage.totalTokens;
  }
  const denom = totalTokens || fallbackTotal;
  return [...totals.entries()]
    .map(([role, stats]) => ({ role, ...stats, sharePercent: pct(stats.tokens, denom) }))
    .sort((left, right) => right.tokens - left.tokens);
}
