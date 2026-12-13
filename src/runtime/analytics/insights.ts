import type { ProviderAnalyticsSnapshot } from '../../shared/analytics';
import { buildProviderInsights, type InsightsProjectionOptions, type ProviderInsightsReport } from '../../shared/analytics-insights';

export class UsageInsightEngine {
  constructor(private readonly clock: () => number = Date.now) {}

  analyze(snapshot: ProviderAnalyticsSnapshot, options: InsightsProjectionOptions = {}): ProviderInsightsReport {
    return buildProviderInsights(snapshot, { now: this.clock(), ...options });
  }

  extractNumericMetrics(report: ProviderInsightsReport): Record<string, number | string> {
    const metrics: Record<string, number | string> = {
      provider: report.provider,
      period: report.period,
      rulesTriggered: report.rules.length,
    };
    for (const rule of report.rules) {
      for (const [key, value] of Object.entries(rule.evidence)) {
        metrics[`${rule.rule}.${key}`] = value;
      }
    }
    if (report.claudeEfficiency) {
      metrics['claude.costPerMessageUsd'] = report.claudeEfficiency.costPerMessageUsd;
      metrics['claude.tokensPerMessage'] = report.claudeEfficiency.tokensPerMessage;
      metrics['claude.realizedCacheSavingsUsd'] = report.claudeEfficiency.realizedCacheSavingsUsd;
      metrics['claude.cacheHitRatio'] = `${report.claudeEfficiency.cacheHitRatio}%`;
      if (report.claudeEfficiency.empiricalCacheWarmthMinutes !== null) {
        metrics['claude.empiricalCacheWarmthMinutes'] = report.claudeEfficiency.empiricalCacheWarmthMinutes;
      }
    }
    if (report.contentAttribution) {
      const c = report.contentAttribution.categories;
      metrics['content.calibrated'] = report.contentAttribution.calibrated ? 'true' : 'false';
      metrics['content.totalTokens'] = report.contentAttribution.totalTokens;
      metrics['content.prompts'] = c.prompts;
      metrics['content.toolResults'] = c.toolResults;
      metrics['content.assistantText'] = c.assistantText;
      metrics['content.thinking'] = c.thinking;
      metrics['content.toolCalls'] = c.toolCalls;
      metrics['content.skills'] = c.skills;
      metrics['content.frameworkOverhead'] = c.frameworkOverhead;
    }
    if (report.antigravitySummary) {
      metrics['antigravity.sessions'] = report.antigravitySummary.sessions;
      metrics['antigravity.turns'] = report.antigravitySummary.turns;
      metrics['antigravity.cacheHitRatio'] = `${report.antigravitySummary.cacheHitRatio}%`;
    }
    if (report.diagnostics) {
      metrics['diagnostics.activeHours'] = report.diagnostics.activeHours;
      if (report.diagnostics.elapsedHourOutputTokensPerHour !== null) {
        metrics['diagnostics.elapsedHourOutputTokensPerHour'] = report.diagnostics.elapsedHourOutputTokensPerHour;
      }
    }
    return metrics;
  }
}
