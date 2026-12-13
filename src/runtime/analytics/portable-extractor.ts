import type { ProviderAnalyticsSnapshot, UtcBucketAggregate } from '../../shared/analytics';
import type { PortableUsageEntry } from '../../shared/analytics-portable';
import { AccountOwnershipResolver } from './project-identity';

function sanitizeProjectSegment(label: string): string {
  return label.trim().replace(/[/\\\0:\s]+/g, '_').slice(0, 80) || 'project';
}

function portableProjectIdentity(label: string): { projectKey: string; projectLabel: string } {
  const trimmed = label.trim();
  if (!trimmed || trimmed === 'Unattributed' || trimmed === 'All projects') {
    return { projectKey: 'unattributed', projectLabel: 'Unattributed' };
  }
  return {
    projectKey: `folder:${sanitizeProjectSegment(trimmed)}`,
    projectLabel: trimmed,
  };
}

interface ProjectSlice {
  projectKey: string;
  projectLabel: string;
  tokens: number;
  pricedTokens: number;
  costUsd: number;
  turns: number;
}

function normalizedProjectSlices(bucket: UtcBucketAggregate): ProjectSlice[] {
  const byKey = new Map<string, ProjectSlice>();
  for (const slice of Object.values(bucket.byProjectHandle ?? {})) {
    if (slice.tokens <= 0 && slice.turns <= 0) continue;
    const { projectKey, projectLabel } = portableProjectIdentity(slice.label);
    const existing = byKey.get(projectKey);
    if (existing) {
      existing.tokens += slice.tokens;
      existing.pricedTokens += slice.pricedTokens ?? slice.tokens;
      existing.costUsd += slice.costUsd;
      existing.turns += slice.turns;
    } else {
      byKey.set(projectKey, {
        projectKey,
        projectLabel,
        tokens: slice.tokens,
        pricedTokens: slice.pricedTokens ?? slice.tokens,
        costUsd: slice.costUsd,
        turns: slice.turns,
      });
    }
  }
  return [...byKey.values()];
}

function scaledInt(value: number | undefined, ratio: number): number {
  if (!value || value <= 0 || ratio <= 0) return 0;
  return Math.round(value * ratio);
}

/**
 * Extracts machine-independent, unsalted PortableUsageEntry rows from live
 * ProviderAnalyticsSnapshots so CLI and VS Code backups share identical
 * entryDigests and portable projectKeys across machines.
 */
export class PortableUsageExtractor {
  extract(
    snapshots: readonly ProviderAnalyticsSnapshot[],
    originId: string,
    myAccountKeys: ReadonlySet<string>,
  ): PortableUsageEntry[] {
    const entries: PortableUsageEntry[] = [];
    for (const snapshot of snapshots) {
      const ownerAccountKey = [...myAccountKeys].find(key => key.startsWith(`${snapshot.provider}:`)) ?? 'unattributed';
      for (const [utcBucket, bucket] of Object.entries(snapshot.buckets ?? {})) {
        if (bucket.totalTokens <= 0 && bucket.turns <= 0) continue;
        const modelEntries = Object.entries(bucket.byModel).filter(([, m]) => m.tokens > 0 || m.turns > 0);
        const models = modelEntries.length > 0
          ? modelEntries
          : [['unknown', { tokens: bucket.totalTokens, costUsd: bucket.costUsd, turns: bucket.turns }] as const];
        const totalModelTokens = models.reduce((sum, [, m]) => sum + m.tokens, 0);
        const projects = normalizedProjectSlices(bucket);
        const projectList: readonly ProjectSlice[] = projects.length > 0
          ? projects
          : [{
            projectKey: 'unattributed',
            projectLabel: 'Unattributed',
            tokens: bucket.totalTokens,
            pricedTokens: bucket.pricedTokens,
            costUsd: bucket.costUsd,
            turns: bucket.turns,
          }];
        const totalProjectTokens = projectList.reduce((sum, p) => sum + p.tokens, 0);

        for (const project of projectList) {
          const projectRatio = totalProjectTokens > 0 ? project.tokens / totalProjectTokens : 1 / projectList.length;
          for (const [model, modelUsage] of models) {
            const modelRatio = totalModelTokens > 0 ? modelUsage.tokens / totalModelTokens : 1 / models.length;
            const share = projectRatio * modelRatio;
            const totalTokens = projects.length === 1 && models.length === 1
              ? bucket.totalTokens
              : Math.round(project.tokens * modelRatio);
            const turns = projects.length === 1 && models.length === 1
              ? bucket.turns
              : Math.max(0, Math.round(project.turns * modelRatio));
            if (totalTokens <= 0 && turns <= 0) continue;

            const pt = 'pricingTokens' in modelUsage ? modelUsage.pricingTokens : undefined;
            const inputTokens = pt
              ? Math.round(pt.freshInput * projectRatio)
              : scaledInt(bucket.inputTokens, share);
            const outputTokens = pt
              ? Math.round(pt.output * projectRatio)
              : scaledInt(bucket.outputTokens, share);
            const cacheReadTokens = pt
              ? Math.round(pt.cacheRead * projectRatio)
              : scaledInt(bucket.cacheReadTokens, share);
            const cacheWrite5mTokens = pt?.cacheWrite5m !== undefined
              ? Math.round(pt.cacheWrite5m * projectRatio)
              : scaledInt(bucket.cacheWrite5mTokens, share);
            const cacheWrite1hTokens = pt?.cacheWrite1h !== undefined
              ? Math.round(pt.cacheWrite1h * projectRatio)
              : scaledInt(bucket.cacheWrite1hTokens, share);
            const reasoningTokens = scaledInt(bucket.reasoningTokens, share);
            const pricedTokens = projects.length === 1 && models.length === 1
              ? bucket.pricedTokens
              : Math.min(totalTokens, Math.round(project.pricedTokens * modelRatio));
            const costUsd = projects.length === 1 && models.length === 1
              ? bucket.costUsd
              : Number((modelUsage.costUsd * projectRatio).toFixed(8));

            entries.push({
              entryDigest: AccountOwnershipResolver.entryDigest(snapshot.provider, `${utcBucket}:${project.projectKey}:${model}`),
              ownerAccountKey,
              originId,
              provider: snapshot.provider,
              utcBucket,
              model,
              projectKey: project.projectKey,
              projectLabel: project.projectLabel,
              turns,
              sessions: Math.max(1, Math.round((bucket.sessions || 1) * share)),
              inputTokens,
              outputTokens,
              cacheReadTokens,
              ...(cacheWrite5mTokens > 0 ? { cacheWrite5mTokens } : {}),
              ...(cacheWrite1hTokens > 0 ? { cacheWrite1hTokens } : {}),
              ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
              pricedTokens,
              totalTokens,
              costUsd,
            });
          }
        }
      }
    }
    return entries;
  }
}
