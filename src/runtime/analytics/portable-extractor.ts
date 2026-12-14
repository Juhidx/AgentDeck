import type { ProviderAnalyticsSnapshot, UtcBucketAggregate } from '../../shared/analytics';
import type { PortableUsageEntry } from '../../shared/analytics-portable';
import { AccountOwnershipResolver } from './project-identity';

function sanitizeProjectSegment(label: string): string {
  const cleaned = label.trim().replace(/[/\\\0:\s]+/g, '_').slice(0, 80);
  return !cleaned || cleaned === '.' || cleaned === '..' ? 'project' : cleaned;
}

function sanitizeProjectLabel(label: string): string {
  const cleaned = label.trim().replace(/[/\\\0]+/g, '_').slice(0, 80).trim();
  return !cleaned || cleaned === '.' || cleaned === '..' ? 'project' : cleaned;
}

function portableProjectIdentity(label: string): { projectKey: string; projectLabel: string } {
  const trimmed = label.trim();
  if (!trimmed || trimmed === 'Unattributed' || trimmed === 'All projects') {
    return { projectKey: 'unattributed', projectLabel: 'Unattributed' };
  }
  return {
    projectKey: `folder:${sanitizeProjectSegment(trimmed)}`,
    projectLabel: sanitizeProjectLabel(trimmed),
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
        const totalModelTurns = models.reduce((sum, [, m]) => sum + m.turns, 0);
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
        const totalProjectTurns = projectList.reduce((sum, p) => sum + p.turns, 0);
        const singleSlice = projectList.length === 1 && models.length === 1;

        for (const project of projectList) {
          const projectTokenRatio = totalProjectTokens > 0
            ? project.tokens / totalProjectTokens
            : (totalProjectTurns > 0 ? project.turns / totalProjectTurns : 1 / projectList.length);
          const projectTurnRatio = totalProjectTurns > 0 ? project.turns / totalProjectTurns : projectTokenRatio;
          for (const [model, modelUsage] of models) {
            const modelTokenRatio = totalModelTokens > 0
              ? modelUsage.tokens / totalModelTokens
              : (totalModelTurns > 0 ? modelUsage.turns / totalModelTurns : 1 / models.length);
            const modelTurnRatio = totalModelTurns > 0 ? modelUsage.turns / totalModelTurns : modelTokenRatio;
            const share = projectTokenRatio * modelTokenRatio;
            const sessionShare = share > 0 ? share : projectTurnRatio * modelTurnRatio;
            const totalTokens = singleSlice
              ? bucket.totalTokens
              : Math.round(project.tokens * modelTokenRatio);
            const turns = singleSlice
              ? bucket.turns
              : projectList.length === 1
                ? modelUsage.turns
                : models.length === 1
                  ? project.turns
                  : Math.max(0, Math.round(project.turns * modelTurnRatio));
            if (totalTokens <= 0 && turns <= 0) continue;

            const pt = 'pricingTokens' in modelUsage ? modelUsage.pricingTokens : undefined;
            const inputTokens = pt
              ? Math.round(pt.freshInput * projectTokenRatio)
              : scaledInt(bucket.inputTokens, share);
            const outputTokens = pt
              ? Math.round(pt.output * projectTokenRatio)
              : scaledInt(bucket.outputTokens, share);
            const cacheReadTokens = pt
              ? Math.round(pt.cacheRead * projectTokenRatio)
              : scaledInt(bucket.cacheReadTokens, share);
            const cacheWrite5mTokens = pt?.cacheWrite5m !== undefined
              ? Math.round(pt.cacheWrite5m * projectTokenRatio)
              : scaledInt(bucket.cacheWrite5mTokens, share);
            const cacheWrite1hTokens = pt?.cacheWrite1h !== undefined
              ? Math.round(pt.cacheWrite1h * projectTokenRatio)
              : scaledInt(bucket.cacheWrite1hTokens, share);
            const reasoningTokens = scaledInt(bucket.reasoningTokens, share);
            const pricedTokens = singleSlice
              ? bucket.pricedTokens
              : Math.min(totalTokens, Math.round(project.pricedTokens * modelTokenRatio));
            const costUsd = singleSlice
              ? bucket.costUsd
              : Number((modelUsage.costUsd * projectTokenRatio).toFixed(8));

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
              sessions: Math.max(1, Math.round((bucket.sessions || 1) * sessionShare)),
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
