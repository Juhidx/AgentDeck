import { createHash } from 'node:crypto';
import {
  comparePortableEntries, comparePortableFallbacks,
  type AnalyticsPortableBundleV1, type OverlapPolicy, type PortableBucketFallback, type PortableUsageEntry,
  type ReconciliationPreview,
} from '../../shared/analytics-portable';
import type { Provider } from '../../shared/providers';

export interface ReconciliationInput {
  bundle: AnalyticsPortableBundleV1;
  existingEntries: readonly PortableUsageEntry[];
  existingFallbacks?: readonly PortableBucketFallback[];
  myAccountKeys: ReadonlySet<string>;
  allowUnattributed?: boolean;
}

export interface ReconciliationResult {
  mergedEntries: PortableUsageEntry[];
  mergedFallbacks: PortableBucketFallback[];
  preview: ReconciliationPreview;
}

interface SealedPlan {
  input: ReconciliationInput;
  preview: ReconciliationPreview;
  createdAt: number;
}

const defaultSealTtlMs = 10 * 60 * 1000;
const maxRetainedSeals = 3;

export class AnalyticsReconciliationMatrix {
  private readonly seals = new Map<string, SealedPlan>();

  constructor(
    private readonly clock: () => number = Date.now,
    private readonly sealTtlMs = defaultSealTtlMs,
  ) {}

  clearSeals(): void {
    this.seals.clear();
  }

  preview(input: ReconciliationInput): ReconciliationPreview {
    this.evictExpired();
    const computed = this.reconcile(input, 'keep-higher');
    const hash = createHash('sha256');
    hash.update(JSON.stringify({
      scope: input.bundle.scope,
      originId: input.bundle.originId,
      projectKey: input.bundle.project?.projectKey ?? null,
      added: computed.preview.addedCells,
      updated: computed.preview.updatedCells,
      skipped: computed.preview.skippedDuplicates,
      foreign: computed.preview.skippedForeignAccountCells,
      ambiguous: computed.preview.ambiguousOverlaps,
    }));
    for (const entry of input.bundle.entries) {
      hash.update(`\nE:${entry.ownerAccountKey}:${entry.entryDigest}:${entry.totalTokens}:${entry.costUsd}`);
    }
    for (const fb of input.bundle.bucketFallbacks ?? []) {
      hash.update(`\nF:${fb.ownerAccountKey}:${fb.originId}:${fb.utcBucket}:${fb.model}:${fb.totalTokens}:${fb.costUsd}`);
    }
    for (const existing of input.existingEntries) {
      hash.update(`\nX:${existing.ownerAccountKey}:${existing.entryDigest}:${existing.totalTokens}`);
    }
    const importSealId = hash.digest('hex').slice(0, 32);
    const preview: ReconciliationPreview = { ...computed.preview, importSealId };
    while (this.seals.size >= maxRetainedSeals) {
      const oldest = this.seals.keys().next().value;
      if (!oldest) break;
      this.seals.delete(oldest);
    }
    this.seals.set(importSealId, { input, preview, createdAt: this.clock() });
    return preview;
  }

  applySealed(importSealId: string, overlapPolicy: OverlapPolicy = 'keep-higher'): ReconciliationResult {
    this.evictExpired();
    const sealed = this.seals.get(importSealId);
    if (!sealed) {
      throw new Error('Import preview seal is unknown or expired. Preview the bundle before importing.');
    }
    const result = this.reconcile(sealed.input, overlapPolicy);
    this.seals.delete(importSealId);
    return { ...result, preview: { ...result.preview, importSealId } };
  }

  private evictExpired(): void {
    const now = this.clock();
    for (const [id, plan] of this.seals) {
      if (now - plan.createdAt > this.sealTtlMs) this.seals.delete(id);
    }
  }

  reconcile(input: ReconciliationInput, overlapPolicy: OverlapPolicy = 'keep-higher'): ReconciliationResult {
    const { bundle, existingEntries, existingFallbacks = [], myAccountKeys } = input;
    const allowUnattributed = input.allowUnattributed ?? (bundle.scope === 'overall');

    const entryMap = new Map<string, PortableUsageEntry>();
    for (const existing of existingEntries) {
      entryMap.set(tier1Key(existing), { ...existing });
    }

    let addedCells = 0;
    let updatedCells = 0;
    let skippedDuplicates = 0;
    let skippedForeignAccountCells = 0;
    let ambiguousOverlaps = 0;
    const providers = new Set<Provider>();
    let oldest: string | undefined;
    let newest: string | undefined;

    const recordMeta = (provider: Provider, bucket: string) => {
      providers.add(provider);
      if (!oldest || bucket < oldest) oldest = bucket;
      if (!newest || bucket > newest) newest = bucket;
    };

    const isOwned = (ownerKey: string): boolean => {
      if (ownerKey === 'unattributed') return allowUnattributed && bundle.scope === 'overall';
      return myAccountKeys.has(ownerKey);
    };

    // Tier 1: Primary digest-keyed entries (exact monotonic max within matching ownerAccountKey).
    for (const incoming of bundle.entries) {
      if (!isOwned(incoming.ownerAccountKey)) {
        skippedForeignAccountCells++;
        continue;
      }
      recordMeta(incoming.provider, incoming.utcBucket);
      const key = tier1Key(incoming);
      const existing = entryMap.get(key);
      if (!existing) {
        entryMap.set(key, { ...incoming });
        addedCells++;
      } else {
        const merged = mergeMonotonicMax(existing, incoming);
        if (merged.changed) {
          entryMap.set(key, merged.value);
          updatedCells++;
        } else {
          skippedDuplicates++;
        }
      }
    }

    // Tier 2: Pre-digest aggregate bucket fallbacks.
    const fallbackMap = new Map<string, PortableBucketFallback>();
    for (const existing of existingFallbacks) {
      fallbackMap.set(tier2CellKey(existing), { ...existing });
    }

    for (const incoming of bundle.bucketFallbacks ?? []) {
      if (!isOwned(incoming.ownerAccountKey)) {
        skippedForeignAccountCells++;
        continue;
      }
      recordMeta(incoming.provider, incoming.utcBucket);
      const key = tier2CellKey(incoming);
      const existing = fallbackMap.get(key);
      if (!existing) {
        fallbackMap.set(key, { ...incoming });
        addedCells++;
      } else if (existing.originId === incoming.originId) {
        const merged = mergeFallbackMax(existing, incoming);
        if (merged.changed) {
          fallbackMap.set(key, merged.value);
          updatedCells++;
        } else {
          skippedDuplicates++;
        }
      } else if (sameCounters(existing, incoming)) {
        skippedDuplicates++;
      } else {
        ambiguousOverlaps++;
        if (overlapPolicy === 'combine') {
          fallbackMap.set(key, combineFallbacks(existing, incoming));
          updatedCells++;
        } else {
          const merged = mergeFallbackMax(existing, incoming);
          if (merged.changed) {
            fallbackMap.set(key, merged.value);
            updatedCells++;
          } else {
            skippedDuplicates++;
          }
        }
      }
    }

    const mergedEntries = [...entryMap.values()].sort(comparePortableEntries);
    const mergedFallbacks = [...fallbackMap.values()].sort(comparePortableFallbacks);

    return {
      mergedEntries,
      mergedFallbacks,
      preview: {
        importSealId: '',
        scope: bundle.scope,
        addedCells,
        updatedCells,
        skippedDuplicates,
        skippedForeignAccountCells,
        ambiguousOverlaps,
        providers: [...providers].sort(),
        ...(oldest && newest && { dateRange: { oldest, newest } }),
      },
    };
  }
}

function tier1Key(entry: Pick<PortableUsageEntry, 'ownerAccountKey' | 'provider' | 'entryDigest'>): string {
  return `${entry.ownerAccountKey}\0${entry.provider}\0${entry.entryDigest}`;
}

function tier2CellKey(entry: Pick<PortableBucketFallback, 'ownerAccountKey' | 'provider' | 'utcBucket' | 'model' | 'projectKey'>): string {
  return `${entry.ownerAccountKey}\0${entry.provider}\0${entry.utcBucket}\0${entry.model}\0${entry.projectKey}`;
}

function sameCounters(a: PortableBucketFallback, b: PortableBucketFallback): boolean {
  return a.turns === b.turns
    && a.sessions === b.sessions
    && a.inputTokens === b.inputTokens
    && a.outputTokens === b.outputTokens
    && a.cacheReadTokens === b.cacheReadTokens
    && (a.cacheWrite5mTokens ?? 0) === (b.cacheWrite5mTokens ?? 0)
    && (a.cacheWrite1hTokens ?? 0) === (b.cacheWrite1hTokens ?? 0)
    && (a.reasoningTokens ?? 0) === (b.reasoningTokens ?? 0)
    && a.pricedTokens === b.pricedTokens
    && a.totalTokens === b.totalTokens
    && a.costUsd === b.costUsd;
}

function mergeMonotonicMax(existing: PortableUsageEntry, incoming: PortableUsageEntry): { value: PortableUsageEntry; changed: boolean } {
  const base = mergeFallbackMax(existing, incoming);
  return { value: { ...base.value, entryDigest: existing.entryDigest }, changed: base.changed };
}

function mergeFallbackMax(existing: PortableBucketFallback, incoming: PortableBucketFallback): { value: PortableBucketFallback; changed: boolean } {
  const turns = Math.max(existing.turns, incoming.turns);
  const sessions = Math.max(existing.sessions, incoming.sessions);
  const inputTokens = Math.max(existing.inputTokens, incoming.inputTokens);
  const outputTokens = Math.max(existing.outputTokens, incoming.outputTokens);
  const cacheReadTokens = Math.max(existing.cacheReadTokens, incoming.cacheReadTokens);
  const cacheWrite5mTokens = Math.max(existing.cacheWrite5mTokens ?? 0, incoming.cacheWrite5mTokens ?? 0);
  const cacheWrite1hTokens = Math.max(existing.cacheWrite1hTokens ?? 0, incoming.cacheWrite1hTokens ?? 0);
  const reasoningTokens = Math.max(existing.reasoningTokens ?? 0, incoming.reasoningTokens ?? 0);
  const pricedTokens = Math.max(existing.pricedTokens, incoming.pricedTokens);
  const totalTokens = Math.max(existing.totalTokens, incoming.totalTokens);
  const costUsd = Math.max(existing.costUsd, incoming.costUsd);

  const changed = turns !== existing.turns
    || sessions !== existing.sessions
    || inputTokens !== existing.inputTokens
    || outputTokens !== existing.outputTokens
    || cacheReadTokens !== existing.cacheReadTokens
    || cacheWrite5mTokens !== (existing.cacheWrite5mTokens ?? 0)
    || cacheWrite1hTokens !== (existing.cacheWrite1hTokens ?? 0)
    || reasoningTokens !== (existing.reasoningTokens ?? 0)
    || pricedTokens !== existing.pricedTokens
    || totalTokens !== existing.totalTokens
    || costUsd !== existing.costUsd;

  return {
    changed,
    value: {
      ...existing,
      turns, sessions, inputTokens, outputTokens, cacheReadTokens,
      ...(cacheWrite5mTokens > 0 && { cacheWrite5mTokens }),
      ...(cacheWrite1hTokens > 0 && { cacheWrite1hTokens }),
      ...(reasoningTokens > 0 && { reasoningTokens }),
      pricedTokens, totalTokens, costUsd,
    },
  };
}

function combineFallbacks(existing: PortableBucketFallback, incoming: PortableBucketFallback): PortableBucketFallback {
  const cacheWrite5mTokens = (existing.cacheWrite5mTokens ?? 0) + (incoming.cacheWrite5mTokens ?? 0);
  const cacheWrite1hTokens = (existing.cacheWrite1hTokens ?? 0) + (incoming.cacheWrite1hTokens ?? 0);
  const reasoningTokens = (existing.reasoningTokens ?? 0) + (incoming.reasoningTokens ?? 0);
  return {
    ...existing,
    turns: existing.turns + incoming.turns,
    sessions: existing.sessions + incoming.sessions,
    inputTokens: existing.inputTokens + incoming.inputTokens,
    outputTokens: existing.outputTokens + incoming.outputTokens,
    cacheReadTokens: existing.cacheReadTokens + incoming.cacheReadTokens,
    ...(cacheWrite5mTokens > 0 && { cacheWrite5mTokens }),
    ...(cacheWrite1hTokens > 0 && { cacheWrite1hTokens }),
    ...(reasoningTokens > 0 && { reasoningTokens }),
    pricedTokens: existing.pricedTokens + incoming.pricedTokens,
    totalTokens: existing.totalTokens + incoming.totalTokens,
    costUsd: existing.costUsd + incoming.costUsd,
  };
}
