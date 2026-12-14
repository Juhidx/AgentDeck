import { createHash } from 'node:crypto';
import type { AnalyticsPreferences, ApiEquivalentCost, ProviderAnalyticsSnapshot, UtcBucketAggregate } from '../../shared/analytics';
import { addModelUsage, addPortableProjectUsage, addProjectUsage, emptyUsageBucket } from '../../shared/analytics-buckets';
import {
  portableGitProjectKeyPattern,
  type PortableBucketFallback,
  type PortableUsageEntry,
} from '../../shared/analytics-portable';
import type { Provider } from '../../shared/providers';
import { AnalyticsArchiveStore, type ImportedStoreState } from './portable-archive';
import { PortableUsageExtractor } from './portable-extractor';
import { AccountOwnershipResolver } from './project-identity';
import { dedupePortableEntries } from './reconciliation-matrix';
import type { AnalyticsStateStore } from './state';

export type ImportedUsageOverlay = (snapshot: ProviderAnalyticsSnapshot) => Promise<ProviderAnalyticsSnapshot>;

function sanitizeFolderSegment(label: string): string {
  const cleaned = label.trim().replace(/[/\\\0:\s]+/g, '_').slice(0, 80);
  return !cleaned || cleaned === '.' || cleaned === '..' ? 'project' : cleaned;
}

function importedProjectHandle(projectKey: string): string {
  return createHash('sha256').update('imported-project\0').update(projectKey).digest('hex');
}

function cloneBucket(bucket: UtcBucketAggregate): UtcBucketAggregate {
  const byModel: UtcBucketAggregate['byModel'] = {};
  for (const [model, usage] of Object.entries(bucket.byModel)) {
    byModel[model] = { ...usage, ...(usage.pricingTokens && { pricingTokens: { ...usage.pricingTokens } }) };
  }
  const byProjectHandle: UtcBucketAggregate['byProjectHandle'] = bucket.byProjectHandle
    ? Object.fromEntries(Object.entries(bucket.byProjectHandle).map(([handle, slice]) => [handle, { ...slice }]))
    : undefined;
  const portableByProjectHandle: UtcBucketAggregate['portableByProjectHandle'] = bucket.portableByProjectHandle
    ? Object.fromEntries(Object.entries(bucket.portableByProjectHandle).map(([handle, slice]) => [handle, { ...slice }]))
    : undefined;
  return {
    ...bucket,
    byModel,
    ...(byProjectHandle && { byProjectHandle }),
    ...(portableByProjectHandle && { portableByProjectHandle }),
  };
}

function isOwnedForOverlay(ownerAccountKey: string, myAccountKeys: ReadonlySet<string>): boolean {
  return ownerAccountKey === 'unattributed' || myAccountKeys.has(ownerAccountKey);
}

interface UsageDelta {
  turns: number;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  reasoningTokens: number;
  pricedTokens: number;
  totalTokens: number;
  costUsd: number;
}

function positiveDelta(incoming: PortableBucketFallback, baseline?: PortableBucketFallback): UsageDelta | undefined {
  const turns = Math.max(0, incoming.turns - (baseline?.turns ?? 0));
  const sessions = Math.max(0, incoming.sessions - (baseline?.sessions ?? 0));
  const inputTokens = Math.max(0, incoming.inputTokens - (baseline?.inputTokens ?? 0));
  const outputTokens = Math.max(0, incoming.outputTokens - (baseline?.outputTokens ?? 0));
  const cacheReadTokens = Math.max(0, incoming.cacheReadTokens - (baseline?.cacheReadTokens ?? 0));
  const cacheWrite5mTokens = Math.max(0, (incoming.cacheWrite5mTokens ?? 0) - (baseline?.cacheWrite5mTokens ?? 0));
  const cacheWrite1hTokens = Math.max(0, (incoming.cacheWrite1hTokens ?? 0) - (baseline?.cacheWrite1hTokens ?? 0));
  const reasoningTokens = Math.max(0, (incoming.reasoningTokens ?? 0) - (baseline?.reasoningTokens ?? 0));
  const pricedTokens = Math.max(0, incoming.pricedTokens - (baseline?.pricedTokens ?? 0));
  const totalTokens = Math.max(0, incoming.totalTokens - (baseline?.totalTokens ?? 0));
  const costUsd = Math.max(0, incoming.costUsd - (baseline?.costUsd ?? 0));

  if (turns === 0 && sessions === 0 && totalTokens === 0 && costUsd === 0 &&
      inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 &&
      cacheWrite5mTokens === 0 && cacheWrite1hTokens === 0 && reasoningTokens === 0) {
    return undefined;
  }
  return {
    turns, sessions, inputTokens, outputTokens, cacheReadTokens,
    cacheWrite5mTokens, cacheWrite1hTokens, reasoningTokens,
    pricedTokens, totalTokens, costUsd,
  };
}

interface OverlayProjectTarget {
  displayHandle: string;
  displayLabel: string;
  displayPortableKey?: string;
  canonical?: {
    handle: string;
    label: string;
    portableKey?: string;
  };
}

function deltaAsFallback(template: PortableBucketFallback, delta: UsageDelta): PortableBucketFallback {
  return {
    ...template,
    turns: delta.turns,
    sessions: delta.sessions,
    inputTokens: delta.inputTokens,
    outputTokens: delta.outputTokens,
    cacheReadTokens: delta.cacheReadTokens,
    ...(delta.cacheWrite5mTokens > 0 && { cacheWrite5mTokens: delta.cacheWrite5mTokens }),
    ...(delta.cacheWrite1hTokens > 0 && { cacheWrite1hTokens: delta.cacheWrite1hTokens }),
    ...(delta.reasoningTokens > 0 && { reasoningTokens: delta.reasoningTokens }),
    pricedTokens: delta.pricedTokens,
    totalTokens: delta.totalTokens,
    costUsd: delta.costUsd,
  };
}

function applyDeltaToBucket(
  bucket: UtcBucketAggregate,
  record: PortableBucketFallback,
  delta: UsageDelta,
  projectTarget: OverlayProjectTarget,
): void {
  bucket.turns += delta.turns;
  bucket.sessions += delta.sessions;
  // Live Codex buckets store total input (fresh + cache reads) in `inputTokens`.
  bucket.inputTokens += record.provider === 'codex'
    ? delta.inputTokens + delta.cacheReadTokens
    : delta.inputTokens;
  bucket.outputTokens += delta.outputTokens;
  bucket.cacheReadTokens += delta.cacheReadTokens;
  if (delta.cacheWrite5mTokens > 0) bucket.cacheWrite5mTokens = (bucket.cacheWrite5mTokens ?? 0) + delta.cacheWrite5mTokens;
  if (delta.cacheWrite1hTokens > 0) bucket.cacheWrite1hTokens = (bucket.cacheWrite1hTokens ?? 0) + delta.cacheWrite1hTokens;
  if (delta.reasoningTokens > 0) bucket.reasoningTokens = (bucket.reasoningTokens ?? 0) + delta.reasoningTokens;
  bucket.pricedTokens += delta.pricedTokens;
  bucket.totalTokens += delta.totalTokens;
  bucket.costUsd += delta.costUsd;

  addModelUsage(bucket, record.model, {
    tokens: delta.totalTokens,
    turns: delta.turns,
    costUsd: delta.costUsd,
  });

  if (delta.totalTokens > 0 || delta.turns > 0) {
    addProjectUsage(bucket, projectTarget.displayHandle, {
      label: projectTarget.displayLabel,
      ...(projectTarget.displayPortableKey && { portableKey: projectTarget.displayPortableKey }),
      tokens: delta.totalTokens,
      turns: delta.turns,
      costUsd: delta.costUsd,
      pricedTokens: delta.pricedTokens,
    });
    if (projectTarget.canonical) {
      addPortableProjectUsage(bucket, projectTarget.canonical.handle, {
        label: projectTarget.canonical.label,
        ...(projectTarget.canonical.portableKey && { portableKey: projectTarget.canonical.portableKey }),
        tokens: delta.totalTokens,
        turns: delta.turns,
        costUsd: delta.costUsd,
        pricedTokens: delta.pricedTokens,
      });
    }
  }
}

function sumFallbackCounters(left: PortableBucketFallback, right: PortableBucketFallback): PortableBucketFallback {
  const cacheWrite5mTokens = (left.cacheWrite5mTokens ?? 0) + (right.cacheWrite5mTokens ?? 0);
  const cacheWrite1hTokens = (left.cacheWrite1hTokens ?? 0) + (right.cacheWrite1hTokens ?? 0);
  const reasoningTokens = (left.reasoningTokens ?? 0) + (right.reasoningTokens ?? 0);
  return {
    ...left,
    turns: left.turns + right.turns,
    sessions: left.sessions + right.sessions,
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    ...(cacheWrite5mTokens > 0 && { cacheWrite5mTokens }),
    ...(cacheWrite1hTokens > 0 && { cacheWrite1hTokens }),
    ...(reasoningTokens > 0 && { reasoningTokens }),
    pricedTokens: left.pricedTokens + right.pricedTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    costUsd: left.costUsd + right.costUsd,
  };
}

function maxEntryCounters(left: PortableUsageEntry, right: PortableUsageEntry): PortableUsageEntry {
  const cacheWrite5mTokens = Math.max(left.cacheWrite5mTokens ?? 0, right.cacheWrite5mTokens ?? 0);
  const cacheWrite1hTokens = Math.max(left.cacheWrite1hTokens ?? 0, right.cacheWrite1hTokens ?? 0);
  const reasoningTokens = Math.max(left.reasoningTokens ?? 0, right.reasoningTokens ?? 0);
  return {
    ...left,
    turns: Math.max(left.turns, right.turns),
    sessions: Math.max(left.sessions, right.sessions),
    inputTokens: Math.max(left.inputTokens, right.inputTokens),
    outputTokens: Math.max(left.outputTokens, right.outputTokens),
    cacheReadTokens: Math.max(left.cacheReadTokens, right.cacheReadTokens),
    ...(cacheWrite5mTokens > 0 && { cacheWrite5mTokens }),
    ...(cacheWrite1hTokens > 0 && { cacheWrite1hTokens }),
    ...(reasoningTokens > 0 && { reasoningTokens }),
    pricedTokens: Math.max(left.pricedTokens, right.pricedTokens),
    totalTokens: Math.max(left.totalTokens, right.totalTokens),
    costUsd: Math.max(left.costUsd, right.costUsd),
  };
}

function summarizeCost(buckets: Readonly<Record<string, UtcBucketAggregate>>): ApiEquivalentCost {
  let usd = 0;
  let pricedTokens = 0;
  let totalTokens = 0;
  for (const bucket of Object.values(buckets)) {
    usd += bucket.costUsd;
    pricedTokens += bucket.pricedTokens;
    totalTokens += bucket.totalTokens;
  }
  return {
    usd,
    pricedTokens,
    totalTokens,
    pricingCoverage: totalTokens > 0 ? pricedTokens / totalTokens : 0,
  };
}

/**
 * Overlays owned imported portable backup entries/fallbacks onto a live
 * single-provider snapshot without double-counting overlapping live sessions
 * or leaking foreign accounts.
 */
export function overlayImportedUsage(
  snapshot: ProviderAnalyticsSnapshot,
  imported: ImportedStoreState,
  myAccountKeys: ReadonlySet<string>,
  activeAccountKeys?: ReadonlyMap<Provider, string>,
  projectGrouping?: AnalyticsPreferences['projectGrouping'],
): ProviderAnalyticsSnapshot {
  if (!snapshot.capabilities.tokens) return snapshot;

  const ownedByDigest = new Map<string, PortableUsageEntry>();
  for (const entry of dedupePortableEntries(
    imported.entries.filter(entry =>
      entry.provider === snapshot.provider && isOwnedForOverlay(entry.ownerAccountKey, myAccountKeys)),
  )) {
    const existing = ownedByDigest.get(entry.entryDigest);
    ownedByDigest.set(entry.entryDigest, existing ? maxEntryCounters(existing, entry) : entry);
  }
  const ownedEntries = [...ownedByDigest.values()];
  const ownedFallbacks = imported.bucketFallbacks.filter(fb =>
    fb.provider === snapshot.provider && isOwnedForOverlay(fb.ownerAccountKey, myAccountKeys));

  if (!ownedEntries.length && !ownedFallbacks.length) return snapshot;

  const liveEntries = new PortableUsageExtractor().extract(
    [snapshot],
    '0000000000000000',
    myAccountKeys,
    activeAccountKeys,
  );
  const liveByDigest = new Map<string, PortableUsageEntry>();
  const liveByCell = new Map<string, PortableBucketFallback>();
  for (const entry of liveEntries) {
    const existingDigest = liveByDigest.get(entry.entryDigest);
    liveByDigest.set(entry.entryDigest, existingDigest ? maxEntryCounters(existingDigest, entry) : entry);

    const cellKey = `${entry.utcBucket}\0${entry.model}\0${entry.projectKey}`;
    const existingCell = liveByCell.get(cellKey);
    liveByCell.set(cellKey, existingCell ? sumFallbackCounters(existingCell, entry) : entry);
  }

  const hasPortableProjection = Object.values(snapshot.buckets ?? {}).some(bucket => bucket.portableByProjectHandle !== undefined);
  let flatDisplayHandle: string | undefined;
  const projectHandleByKey = new Map<string, string>();
  const canonicalHandleByKey = new Map<string, string>();
  for (const bucket of Object.values(snapshot.buckets ?? {})) {
    for (const [handle, slice] of Object.entries(bucket.byProjectHandle ?? {})) {
      if (slice.label === 'All projects' && bucket.portableByProjectHandle) {
        flatDisplayHandle ??= handle;
      }
      if (slice.portableKey && !projectHandleByKey.has(slice.portableKey)) {
        projectHandleByKey.set(slice.portableKey, handle);
      }
      if (slice.label === 'Unattributed') {
        if (!projectHandleByKey.has('unattributed')) projectHandleByKey.set('unattributed', handle);
      } else if (slice.label !== 'All projects') {
        const folderKey = `folder:${sanitizeFolderSegment(slice.label)}`;
        if (!projectHandleByKey.has(folderKey)) projectHandleByKey.set(folderKey, handle);
      }
    }
    for (const [handle, slice] of Object.entries(bucket.portableByProjectHandle ?? {})) {
      if (slice.portableKey && !canonicalHandleByKey.has(slice.portableKey)) {
        canonicalHandleByKey.set(slice.portableKey, handle);
      }
      if (slice.label === 'Unattributed') {
        if (!canonicalHandleByKey.has('unattributed')) canonicalHandleByKey.set('unattributed', handle);
      } else {
        const folderKey = `folder:${sanitizeFolderSegment(slice.label)}`;
        if (!canonicalHandleByKey.has(folderKey)) canonicalHandleByKey.set(folderKey, handle);
      }
    }
  }

  const isFlat = projectGrouping === 'flat' || (projectGrouping === undefined && flatDisplayHandle !== undefined);
  if (isFlat && !flatDisplayHandle) {
    flatDisplayHandle = importedProjectHandle('flat:all-projects');
  }
  const trackPortable = hasPortableProjection || isFlat;

  const resolveProjectHandle = (projectKey: string, map: Map<string, string>): string => {
    const existing = map.get(projectKey);
    if (existing) return existing;
    const created = importedProjectHandle(projectKey);
    map.set(projectKey, created);
    return created;
  };

  const resolveProjectTarget = (record: PortableBucketFallback): OverlayProjectTarget => {
    const portableKey = portableGitProjectKeyPattern.test(record.projectKey) ? record.projectKey : undefined;
    const canonical = trackPortable
      ? {
        handle: resolveProjectHandle(record.projectKey, canonicalHandleByKey),
        label: record.projectLabel,
        ...(portableKey && { portableKey }),
      }
      : undefined;
    if (isFlat && flatDisplayHandle && record.projectKey !== 'unattributed') {
      return {
        displayHandle: flatDisplayHandle,
        displayLabel: 'All projects',
        ...(canonical && { canonical }),
      };
    }
    return {
      displayHandle: resolveProjectHandle(record.projectKey, projectHandleByKey),
      displayLabel: record.projectLabel,
      ...(portableKey && { displayPortableKey: portableKey }),
      ...(canonical && { canonical }),
    };
  };

  let mergedBuckets: Record<string, UtcBucketAggregate> | undefined;
  const clonedKeys = new Set<string>();
  const mutableBucket = (utcBucket: string): UtcBucketAggregate => {
    mergedBuckets ??= { ...(snapshot.buckets ?? {}) };
    if (!clonedKeys.has(utcBucket)) {
      const existing = mergedBuckets[utcBucket];
      mergedBuckets[utcBucket] = existing ? cloneBucket(existing) : emptyUsageBucket();
      clonedKeys.add(utcBucket);
    }
    return mergedBuckets[utcBucket]!;
  };

  let changed = false;
  for (const entry of ownedEntries) {
    const live = liveByDigest.get(entry.entryDigest);
    const delta = positiveDelta(entry, live);
    if (!delta) continue;
    applyDeltaToBucket(mutableBucket(entry.utcBucket), entry, delta, resolveProjectTarget(entry));
    const cellKey = `${entry.utcBucket}\0${entry.model}\0${entry.projectKey}`;
    const applied = deltaAsFallback(entry, delta);
    const existingCell = liveByCell.get(cellKey);
    liveByCell.set(cellKey, existingCell ? sumFallbackCounters(existingCell, applied) : applied);
    changed = true;
  }

  for (const fallback of ownedFallbacks) {
    const cellKey = `${fallback.utcBucket}\0${fallback.model}\0${fallback.projectKey}`;
    const live = liveByCell.get(cellKey);
    const delta = positiveDelta(fallback, live);
    if (!delta) continue;
    applyDeltaToBucket(mutableBucket(fallback.utcBucket), fallback, delta, resolveProjectTarget(fallback));
    const applied = deltaAsFallback(fallback, delta);
    liveByCell.set(cellKey, live ? sumFallbackCounters(live, applied) : applied);
    changed = true;
  }

  if (!changed || !mergedBuckets) return snapshot;
  return {
    ...snapshot,
    buckets: mergedBuckets,
    apiEquivalentCost: summarizeCost(mergedBuckets),
  };
}

export function createImportedUsageOverlay(
  archiveStore: Pick<AnalyticsArchiveStore, 'loadImported'> = new AnalyticsArchiveStore(),
  ownership: Pick<AccountOwnershipResolver, 'resolveMyAccountKeys'> & Partial<Pick<AccountOwnershipResolver, 'resolveOwnership'>> = new AccountOwnershipResolver(),
  state?: Pick<AnalyticsStateStore, 'preferences'>,
): ImportedUsageOverlay {
  return async snapshot => {
    if (!snapshot.capabilities.tokens) return snapshot;
    const imported = await archiveStore.loadImported().catch(() => ({ entries: [], bucketFallbacks: [] }));
    if (!imported.entries.length && !imported.bucketFallbacks.length) return snapshot;
    const [{ myAccountKeys, activeAccountKeys }, preferences] = await Promise.all([
      typeof ownership.resolveOwnership === 'function'
        ? ownership.resolveOwnership()
        : ownership.resolveMyAccountKeys().then(myAccountKeys => ({
          myAccountKeys,
          activeAccountKeys: new Map<Provider, string>(),
        })),
      state ? state.preferences().catch(() => undefined) : Promise.resolve(undefined),
    ]);
    return overlayImportedUsage(snapshot, imported, myAccountKeys, activeAccountKeys, preferences?.projectGrouping);
  };
}
