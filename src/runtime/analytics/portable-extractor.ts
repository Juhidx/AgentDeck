import type { ProjectUsageAggregate, ProviderAnalyticsSnapshot, UtcBucketAggregate } from '../../shared/analytics';
import { bucketInputStats, emptyUsageBucket, mergeUsageBucket } from '../../shared/analytics-buckets';
import {
  portableDigestPattern,
  portableGitProjectKeyPattern,
  type PortableUsageEntry,
} from '../../shared/analytics-portable';
import type { Provider } from '../../shared/providers';
import { AccountOwnershipResolver } from './project-identity';

function sanitizeProjectSegment(label: string): string {
  const cleaned = label.trim().replace(/[/\\\0:\s]+/g, '_').slice(0, 80);
  return !cleaned || cleaned === '.' || cleaned === '..' ? 'project' : cleaned;
}

function sanitizeProjectLabel(label: string): string {
  const cleaned = label.trim().replace(/[/\\\0]+/g, '_').slice(0, 80).trim();
  return !cleaned || cleaned === '.' || cleaned === '..' ? 'project' : cleaned;
}

function portableProjectIdentity(label: string, portableKey?: string): { projectKey: string; projectLabel: string } {
  if (portableKey && portableGitProjectKeyPattern.test(portableKey)) {
    return {
      projectKey: portableKey,
      projectLabel: sanitizeProjectLabel(label),
    };
  }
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
  for (const slice of Object.values(bucket.portableByProjectHandle ?? bucket.byProjectHandle ?? {})) {
    if (slice.tokens <= 0 && slice.turns <= 0) continue;
    const { projectKey, projectLabel } = portableProjectIdentity(slice.label, slice.portableKey);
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

function resolveOwnerAccountKey(
  provider: Provider,
  myAccountKeys: ReadonlySet<string>,
  activeAccountKeys?: ReadonlyMap<Provider, string>,
): string {
  const prefix = `${provider}:`;
  const matching: string[] = [];
  for (const key of myAccountKeys) {
    if (key.startsWith(prefix)) matching.push(key);
  }
  if (matching.length === 1) return matching[0]!;
  if (matching.length > 1) {
    const active = activeAccountKeys?.get(provider);
    if (active && myAccountKeys.has(active)) return active;
  }
  return 'unattributed';
}

function utcHourBucketFromTimestamp(timestamp: string): string | undefined {
  const hour = timestamp.slice(0, 13);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour)) return hour;
  const day = timestamp.slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
  return undefined;
}

interface PendingEntry {
  entry: Omit<PortableUsageEntry, 'sessions'>;
  share: number;
}

function apportionSessions(pending: readonly PendingEntry[], totalSessions: number): PortableUsageEntry[] {
  const count = Math.max(0, Math.round(totalSessions));
  if (!pending.length) return [];
  const sorted = [...pending].sort((left, right) =>
    right.entry.totalTokens - left.entry.totalTokens ||
    right.entry.turns - left.entry.turns ||
    left.entry.projectKey.localeCompare(right.entry.projectKey) ||
    left.entry.model.localeCompare(right.entry.model));
  if (count === 0) {
    return sorted.map(item => ({ ...item.entry, sessions: 0 }));
  }
  const totalShare = sorted.reduce((sum, item) => sum + item.share, 0);
  const exact = sorted.map(item => (totalShare > 0 ? (item.share / totalShare) * count : count / sorted.length));
  const floors = exact.map(value => Math.floor(value));
  let remainder = count - floors.reduce((sum, value) => sum + value, 0);
  const order = exact
    .map((value, index) => ({ index, frac: value - floors[index]! }))
    .sort((left, right) => right.frac - left.frac || left.index - right.index);
  for (const { index } of order) {
    if (remainder <= 0) break;
    floors[index] = (floors[index] ?? 0) + 1;
    remainder--;
  }
  return sorted.map((item, index) => ({ ...item.entry, sessions: floors[index] ?? 0 }));
}

function extractBucketEntries(
  provider: Provider,
  ownerAccountKey: string,
  originId: string,
  utcBucket: string,
  bucket: UtcBucketAggregate,
  sessionDigest?: string,
  sessionCount = sessionDigest ? 1 : bucket.sessions,
): PortableUsageEntry[] {
  if (bucket.totalTokens <= 0 && bucket.turns <= 0) return [];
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
  const pending: PendingEntry[] = [];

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
      const fallbackFreshInput = pt ? 0 : bucketInputStats(bucket).freshInput;
      const inputTokens = pt
        ? Math.round(pt.freshInput * projectTokenRatio)
        : scaledInt(fallbackFreshInput, share);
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

      const digestInput = sessionDigest
        ? `${sessionDigest}:${utcBucket}:${project.projectKey}:${model}`
        : `${utcBucket}:${project.projectKey}:${model}`;

      pending.push({
        share: sessionShare,
        entry: {
          entryDigest: AccountOwnershipResolver.entryDigest(provider, digestInput),
          ownerAccountKey,
          originId,
          provider,
          utcBucket,
          model,
          projectKey: project.projectKey,
          projectLabel: project.projectLabel,
          turns,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          ...(cacheWrite5mTokens > 0 ? { cacheWrite5mTokens } : {}),
          ...(cacheWrite1hTokens > 0 ? { cacheWrite1hTokens } : {}),
          ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
          pricedTokens,
          totalTokens,
          costUsd,
        },
      });
    }
  }

  return apportionSessions(pending, sessionCount);
}

function subtractProjectMap(
  total: Record<string, ProjectUsageAggregate> | undefined,
  covered: Record<string, ProjectUsageAggregate> | undefined,
): Record<string, ProjectUsageAggregate> {
  const result: Record<string, ProjectUsageAggregate> = {};
  for (const [handle, slice] of Object.entries(total ?? {})) {
    const sub = covered?.[handle];
    const tokens = Math.max(0, slice.tokens - (sub?.tokens ?? 0));
    const turns = Math.max(0, slice.turns - (sub?.turns ?? 0));
    const costUsd = Math.max(0, Number((slice.costUsd - (sub?.costUsd ?? 0)).toFixed(8)));
    const pricedTokens = slice.pricedTokens !== undefined
      ? Math.max(0, slice.pricedTokens - (sub?.pricedTokens ?? 0))
      : undefined;
    if (tokens > 0 || turns > 0) {
      result[handle] = {
        label: slice.label,
        ...(slice.portableKey ? { portableKey: slice.portableKey } : {}),
        tokens,
        turns,
        costUsd,
        ...(pricedTokens !== undefined ? { pricedTokens } : {}),
      };
    }
  }
  return result;
}

function subtractBucket(total: UtcBucketAggregate, covered: UtcBucketAggregate): UtcBucketAggregate {
  const byModel: UtcBucketAggregate['byModel'] = {};
  for (const [model, usage] of Object.entries(total.byModel)) {
    const sub = covered.byModel[model];
    const tokens = Math.max(0, usage.tokens - (sub?.tokens ?? 0));
    const turns = Math.max(0, usage.turns - (sub?.turns ?? 0));
    const costUsd = Math.max(0, Number((usage.costUsd - (sub?.costUsd ?? 0)).toFixed(8)));
    if (tokens > 0 || turns > 0) {
      byModel[model] = {
        tokens,
        turns,
        costUsd,
        ...(usage.effort ? { effort: usage.effort } : {}),
      };
    }
  }
  const byProjectHandle = subtractProjectMap(total.byProjectHandle, covered.byProjectHandle);
  const portableByProjectHandle = total.portableByProjectHandle
    ? subtractProjectMap(total.portableByProjectHandle, covered.portableByProjectHandle ?? covered.byProjectHandle)
    : undefined;
  const cacheWrite5m = Math.max(0, (total.cacheWrite5mTokens ?? 0) - (covered.cacheWrite5mTokens ?? 0));
  const cacheWrite1h = Math.max(0, (total.cacheWrite1hTokens ?? 0) - (covered.cacheWrite1hTokens ?? 0));
  const cacheWriteUnknown = Math.max(0, (total.cacheWriteUnknownTokens ?? 0) - (covered.cacheWriteUnknownTokens ?? 0));
  const reasoning = Math.max(0, (total.reasoningTokens ?? 0) - (covered.reasoningTokens ?? 0));
  return {
    turns: Math.max(0, total.turns - covered.turns),
    sessions: Math.max(0, total.sessions - covered.sessions),
    inputTokens: Math.max(0, total.inputTokens - covered.inputTokens),
    outputTokens: Math.max(0, total.outputTokens - covered.outputTokens),
    cacheReadTokens: Math.max(0, total.cacheReadTokens - covered.cacheReadTokens),
    ...(cacheWrite5m > 0 ? { cacheWrite5mTokens: cacheWrite5m } : {}),
    ...(cacheWrite1h > 0 ? { cacheWrite1hTokens: cacheWrite1h } : {}),
    ...(cacheWriteUnknown > 0 ? { cacheWriteUnknownTokens: cacheWriteUnknown } : {}),
    ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
    pricedTokens: Math.max(0, total.pricedTokens - covered.pricedTokens),
    totalTokens: Math.max(0, total.totalTokens - covered.totalTokens),
    costUsd: Math.max(0, Number((total.costUsd - covered.costUsd).toFixed(8))),
    byModel,
    ...(Object.keys(byProjectHandle).length > 0 ? { byProjectHandle } : {}),
    ...(portableByProjectHandle && Object.keys(portableByProjectHandle).length > 0 ? { portableByProjectHandle } : {}),
  };
}

function addCoveredBucket(map: Map<string, UtcBucketAggregate>, utcBucket: string, slice: UtcBucketAggregate): void {
  let acc = map.get(utcBucket);
  if (!acc) {
    acc = emptyUsageBucket();
    map.set(utcBucket, acc);
  }
  mergeUsageBucket(acc, slice);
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
    activeAccountKeys?: ReadonlyMap<Provider, string>,
  ): PortableUsageEntry[] {
    const entries: PortableUsageEntry[] = [];
    for (const snapshot of snapshots) {
      const ownerAccountKey = resolveOwnerAccountKey(snapshot.provider, myAccountKeys, activeAccountKeys);
      const activeSessions = (snapshot.sessionRows ?? []).filter(row => row.usage.totalTokens > 0 || row.usage.turns > 0);
      const coveredByBucket = new Map<string, UtcBucketAggregate>();

      for (const row of activeSessions) {
        if (typeof row.portableSessionDigest !== 'string' || !portableDigestPattern.test(row.portableSessionDigest)) {
          continue;
        }
        const perBucket = row.usageByUtcBucket && Object.keys(row.usageByUtcBucket).length > 0
          ? Object.entries(row.usageByUtcBucket).sort(([left], [right]) => left.localeCompare(right))
          : (() => {
            const utcBucket = utcHourBucketFromTimestamp(row.startedAt) ?? utcHourBucketFromTimestamp(row.lastActiveAt);
            return utcBucket ? [[utcBucket, row.usage] as const] : [];
          })();
        if (!perBucket.length) continue;

        let assignedSession = false;
        for (const [utcBucket, slice] of perBucket) {
          if (slice.totalTokens <= 0 && slice.turns <= 0) continue;
          const sessionCount = assignedSession ? 0 : 1;
          assignedSession = true;
          entries.push(...extractBucketEntries(
            snapshot.provider,
            ownerAccountKey,
            originId,
            utcBucket,
            slice,
            row.portableSessionDigest,
            sessionCount,
          ));
          addCoveredBucket(coveredByBucket, utcBucket, { ...slice, sessions: sessionCount });
        }
      }

      for (const [utcBucket, bucket] of Object.entries(snapshot.buckets ?? {})) {
        const covered = coveredByBucket.get(utcBucket);
        const residual = covered ? subtractBucket(bucket, covered) : bucket;
        if (residual.totalTokens <= 0 && residual.turns <= 0) continue;
        entries.push(...extractBucketEntries(snapshot.provider, ownerAccountKey, originId, utcBucket, residual));
      }
    }
    return entries;
  }
}
