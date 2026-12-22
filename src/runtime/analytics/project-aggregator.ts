import type { UtcBucketAggregate } from '../../shared/analytics';
import { allowsUnattributedHistory } from '../../shared/analytics-portable';
import { addModelUsage, emptyUsageBucket } from '../../shared/analytics-buckets';
import type {
  AnalyticsPortableBundleV1, CrossProviderProjectSnapshot, PortableBucketFallback, PortableUsageEntry,
} from '../../shared/analytics-portable';
import type { Provider } from '../../shared/providers';
import { dedupePortableEntries } from './reconciliation-matrix';

export interface ProjectAggregationInput {
  myEntries: readonly PortableUsageEntry[];
  myFallbacks?: readonly PortableBucketFallback[];
  myAccountKeys: ReadonlySet<string>;
  projectLedgers?: readonly { bundle: AnalyticsPortableBundleV1; ledgerEnabled: boolean }[];
}

export class CrossProviderProjectAggregator {
  aggregate(input: ProjectAggregationInput): CrossProviderProjectSnapshot[] {
    const { myEntries, myFallbacks = [], myAccountKeys, projectLedgers = [] } = input;
    const projects = new Map<string, {
      projectKey: string;
      label: string;
      ledgerEnabled: boolean;
      myRecords: PortableBucketFallback[];
      ledgerAllEntries: PortableUsageEntry[];
    }>();

    const ensureProject = (projectKey: string, label: string, ledgerEnabled = false) => {
      const existing = projects.get(projectKey);
      if (existing) {
        if (ledgerEnabled) existing.ledgerEnabled = true;
        return existing;
      }
      const created = { projectKey, label, ledgerEnabled, myRecords: [], ledgerAllEntries: [] };
      projects.set(projectKey, created);
      return created;
    };

    // Only include entries owned by myAccountKeys (or unattributed from personal backups, never from shared ledgers).
    // Deduplicate tier-1 entries by (ownerAccountKey, provider, entryDigest) with monotonic max so overlapping
    // live and imported copies never double-count.
    const deduplicatedMyEntries = dedupePortableEntries(myEntries);
    for (const entry of [...deduplicatedMyEntries, ...myFallbacks]) {
      if (entry.ownerAccountKey === 'unattributed' ? !allowsUnattributedHistory(entry.provider) :
        !myAccountKeys.has(entry.ownerAccountKey)) continue;
      ensureProject(entry.projectKey, entry.projectLabel).myRecords.push(entry);
    }

    for (const { bundle, ledgerEnabled } of projectLedgers) {
      if (bundle.scope !== 'project' || !bundle.project) continue;
      const target = ensureProject(bundle.project.projectKey, bundle.project.label, ledgerEnabled);
      for (const entry of bundle.entries) {
        target.ledgerAllEntries.push(entry);
      }
    }

    const snapshots: CrossProviderProjectSnapshot[] = [];
    for (const project of projects.values()) {
      snapshots.push(buildSnapshot({
        ...project,
        ledgerAllEntries: dedupePortableEntries(project.ledgerAllEntries),
      }));
    }
    return snapshots.sort((a, b) =>
      b.myUsage.combined.processedTokens - a.myUsage.combined.processedTokens || a.label.localeCompare(b.label));
  }
}

function buildSnapshot(project: {
  projectKey: string;
  label: string;
  ledgerEnabled: boolean;
  myRecords: readonly PortableBucketFallback[];
  ledgerAllEntries: readonly PortableUsageEntry[];
}): CrossProviderProjectSnapshot {
  let combinedTurns = 0;
  let combinedSessions = 0;
  let combinedTokens = 0;
  const activeDays = new Set<string>();
  const providersPresent = new Set<Provider>();
  const byProvider: CrossProviderProjectSnapshot['myUsage']['byProvider'] = {};

  for (const record of project.myRecords) {
    providersPresent.add(record.provider);
    combinedTurns += record.turns;
    combinedSessions += record.sessions;
    combinedTokens += record.totalTokens;
    activeDays.add(record.utcBucket.slice(0, 10));

    let prov = byProvider[record.provider];
    if (!prov) {
      prov = { turns: 0, sessions: 0, processedTokens: 0, buckets: {} };
      byProvider[record.provider] = prov;
    }
    prov.turns += record.turns;
    prov.sessions += record.sessions;
    prov.processedTokens += record.totalTokens;

    const buckets = prov.buckets as Record<string, UtcBucketAggregate>;
    const bucket = buckets[record.utcBucket] ?? (buckets[record.utcBucket] = emptyUsageBucket());
    bucket.turns += record.turns;
    bucket.inputTokens += record.inputTokens;
    bucket.outputTokens += record.outputTokens;
    bucket.cacheReadTokens += record.cacheReadTokens;
    bucket.cacheWrite5mTokens = (bucket.cacheWrite5mTokens ?? 0) + (record.cacheWrite5mTokens ?? 0);
    bucket.cacheWrite1hTokens = (bucket.cacheWrite1hTokens ?? 0) + (record.cacheWrite1hTokens ?? 0);
    bucket.reasoningTokens = (bucket.reasoningTokens ?? 0) + (record.reasoningTokens ?? 0);
    bucket.pricedTokens += record.pricedTokens;
    bucket.totalTokens += record.totalTokens;
    bucket.costUsd += record.costUsd;
    addModelUsage(bucket, record.model, { tokens: record.totalTokens, turns: record.turns, costUsd: record.costUsd });
  }

  // Finalize per-provider cost & pricingCoverage (omitted for degraded providers).
  for (const [provider, prov] of Object.entries(byProvider)) {
    if (!prov || (provider !== 'claude' && provider !== 'codex' && provider !== 'antigravity')) continue;
    const allBuckets = Object.values(prov.buckets);
    const totalTokens = allBuckets.reduce((sum, b) => sum + b.totalTokens, 0);
    const pricedTokens = allBuckets.reduce((sum, b) => sum + b.pricedTokens, 0);
    const costUsd = allBuckets.reduce((sum, b) => sum + b.costUsd, 0);
    prov.costUsd = costUsd;
    prov.pricingCoverage = totalTokens > 0 ? pricedTokens / totalTokens : 0;
  }

  let wholeProjectCost: CrossProviderProjectSnapshot['wholeProjectCost'];
  if (project.ledgerAllEntries.length > 0) {
    const accounts = new Set<string>();
    const totals = new Map<'claude' | 'codex' | 'antigravity', { costUsd: number; pricedTokens: number; totalTokens: number }>();
    let hasUnpricedUsage = false;

    for (const entry of project.ledgerAllEntries) {
      accounts.add(entry.ownerAccountKey);
      if (entry.provider !== 'claude' && entry.provider !== 'codex' && entry.provider !== 'antigravity') continue;
      const current = totals.get(entry.provider) ?? { costUsd: 0, pricedTokens: 0, totalTokens: 0 };
      current.costUsd += entry.costUsd;
      current.pricedTokens += entry.pricedTokens;
      current.totalTokens += entry.totalTokens;
      if (entry.pricedTokens < entry.totalTokens) hasUnpricedUsage = true;
      totals.set(entry.provider, current);
    }

    const byProviderCostUsd: NonNullable<CrossProviderProjectSnapshot['wholeProjectCost']>['byProviderCostUsd'] = {};
    let combinedEstimatedCostUsd = 0;
    for (const [provider, stat] of totals) {
      byProviderCostUsd[provider] = {
        costUsd: stat.costUsd,
        pricingCoverage: stat.totalTokens > 0 ? stat.pricedTokens / stat.totalTokens : 0,
      };
      combinedEstimatedCostUsd += stat.costUsd;
    }

    wholeProjectCost = {
      accountCount: accounts.size,
      byProviderCostUsd,
      combinedEstimatedCostUsd,
      hasUnpricedUsage,
    };
  }

  return {
    projectKey: project.projectKey,
    label: project.label,
    ledgerEnabled: project.ledgerEnabled,
    myUsage: {
      combined: {
        turns: combinedTurns,
        sessions: combinedSessions,
        processedTokens: combinedTokens,
        activeDays: activeDays.size,
        providersPresent: [...providersPresent].sort(),
      },
      byProvider,
    },
    ...(wholeProjectCost && { wholeProjectCost }),
  };
}
