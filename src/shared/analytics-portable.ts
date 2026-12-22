import type { UtcBucketAggregate } from './analytics';
import { isProvider, type Provider } from './providers';
import { isoTimestamp, object } from './validation';

export type OverlapPolicy = 'keep-higher' | 'combine';

export interface PortableUsageEntry {
  entryDigest: string;
  ownerAccountKey: string;
  originId: string;
  provider: Provider;
  utcBucket: string;
  model: string;
  projectKey: string;
  projectLabel: string;
  turns: number;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  reasoningTokens?: number;
  pricedTokens: number;
  totalTokens: number;
  costUsd: number;
}

export type PortableBucketFallback = Omit<PortableUsageEntry, 'entryDigest'>;

export interface AnalyticsPortableBundleV1 {
  schemaVersion: 1;
  scope: 'overall' | 'project';
  exportedAt: string;
  originId: string;
  project?: { projectKey: string; label: string };
  entries: PortableUsageEntry[];
  bucketFallbacks?: PortableBucketFallback[];
}

export interface ReconciliationPreview {
  importSealId: string;
  scope: 'overall' | 'project';
  addedCells: number;
  updatedCells: number;
  skippedDuplicates: number;
  skippedForeignAccountCells: number;
  skippedUnattributedCells?: number;
  ambiguousOverlaps: number;
  providers: readonly Provider[];
  dateRange?: { oldest: string; newest: string };
}

export function allowsUnattributedHistory(provider: Provider): boolean {
  return provider === 'cursor' || provider === 'kimi';
}

export interface CrossProviderProjectSnapshot {
  projectKey: string;
  label: string;
  ledgerEnabled: boolean;
  myUsage: {
    combined: {
      turns: number;
      sessions: number;
      processedTokens: number;
      activeDays: number;
      providersPresent: readonly Provider[];
    };
    byProvider: Partial<Record<Provider, {
      turns: number;
      sessions: number;
      processedTokens: number;
      costUsd?: number;
      pricingCoverage?: number;
      buckets: Readonly<Record<string, UtcBucketAggregate>>;
    }>>;
  };
  wholeProjectCost?: {
    accountCount: number;
    byProviderCostUsd: Partial<Record<'claude' | 'codex' | 'antigravity', { costUsd: number; pricingCoverage: number }>>;
    combinedEstimatedCostUsd: number;
    hasUnpricedUsage: boolean;
  };
}

const hex16 = /^[a-f0-9]{16}$/;
export const portableDigestPattern = /^[a-f0-9]{24}$/;
export const portableGitProjectKeyPattern = /^(?:git:[a-f0-9]{24,64}|git-root:[a-f0-9]{7,64})$/;
export const portableProjectKeyPattern = /^(?:unattributed|git:[a-f0-9]{24,64}|git-root:[a-f0-9]{7,64}|folder:[^/\\\0]{1,80})$/;
const hex24 = portableDigestPattern;
const ownerKeyPattern = /^(?:unattributed|(?:claude|codex|antigravity|copilot|cursor|kimi):[a-f0-9]{24})$/;
const utcBucketPattern = /^\d{4}-\d{2}-\d{2}(?:T\d{2})?$/;
const projectKeyPattern = portableProjectKeyPattern;
const maxEntries = 250_000;
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype']);

export function hasForbiddenKeys(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(item => hasForbiddenKeys(item, depth + 1));
  for (const key of Object.keys(value)) {
    if (forbiddenKeys.has(key)) return true;
    if (hasForbiddenKeys((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function safeLabel(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.length || value.length > 80) return;
  if (/[/\\\0]/.test(value) || value === '.' || value === '..') return;
  return value;
}

function parseEntryBase(raw: unknown): PortableBucketFallback | undefined {
  const data = object(raw);
  if (!data) return;
  const ownerAccountKey = typeof data.ownerAccountKey === 'string' && ownerKeyPattern.test(data.ownerAccountKey)
    ? data.ownerAccountKey : undefined;
  const originId = typeof data.originId === 'string' && hex16.test(data.originId) ? data.originId : undefined;
  const provider = isProvider(data.provider) ? data.provider : undefined;
  if (ownerAccountKey && ownerAccountKey !== 'unattributed' && !ownerAccountKey.startsWith(provider + ':')) return;
  const utcBucket = typeof data.utcBucket === 'string' && utcBucketPattern.test(data.utcBucket) ? data.utcBucket : undefined;
  const model = typeof data.model === 'string' && data.model.length > 0 && data.model.length <= 160 && !data.model.includes('\0')
    ? data.model : undefined;
  const projectKey = typeof data.projectKey === 'string' && projectKeyPattern.test(data.projectKey) ? data.projectKey : undefined;
  const projectLabel = safeLabel(data.projectLabel);
  const turns = nonNegativeNumber(data.turns);
  const sessions = nonNegativeNumber(data.sessions);
  const inputTokens = nonNegativeNumber(data.inputTokens);
  const outputTokens = nonNegativeNumber(data.outputTokens);
  const cacheReadTokens = nonNegativeNumber(data.cacheReadTokens);
  const pricedTokens = nonNegativeNumber(data.pricedTokens);
  const totalTokens = nonNegativeNumber(data.totalTokens);
  const costUsd = nonNegativeNumber(data.costUsd);
  if (!ownerAccountKey || !originId || !provider || !utcBucket || !model || !projectKey || !projectLabel ||
      turns === undefined || sessions === undefined || inputTokens === undefined || outputTokens === undefined ||
      cacheReadTokens === undefined || pricedTokens === undefined || totalTokens === undefined || costUsd === undefined) {
    return;
  }
  const cacheWrite5mTokens = data.cacheWrite5mTokens === undefined ? undefined : nonNegativeNumber(data.cacheWrite5mTokens);
  const cacheWrite1hTokens = data.cacheWrite1hTokens === undefined ? undefined : nonNegativeNumber(data.cacheWrite1hTokens);
  const reasoningTokens = data.reasoningTokens === undefined ? undefined : nonNegativeNumber(data.reasoningTokens);
  if ((data.cacheWrite5mTokens !== undefined && cacheWrite5mTokens === undefined) ||
      (data.cacheWrite1hTokens !== undefined && cacheWrite1hTokens === undefined) ||
      (data.reasoningTokens !== undefined && reasoningTokens === undefined)) {
    return;
  }
  return {
    ownerAccountKey, originId, provider, utcBucket, model, projectKey, projectLabel,
    turns, sessions, inputTokens, outputTokens, cacheReadTokens,
    ...(cacheWrite5mTokens !== undefined && { cacheWrite5mTokens }),
    ...(cacheWrite1hTokens !== undefined && { cacheWrite1hTokens }),
    ...(reasoningTokens !== undefined && { reasoningTokens }),
    pricedTokens, totalTokens, costUsd,
  };
}

function parsePortableEntry(raw: unknown): PortableUsageEntry | undefined {
  const data = object(raw);
  if (!data || typeof data.entryDigest !== 'string' || !hex24.test(data.entryDigest)) return;
  const base = parseEntryBase(data);
  if (!base) return;
  return { entryDigest: data.entryDigest, ...base };
}

export function parsePortableBundle(input: unknown): AnalyticsPortableBundleV1 | undefined {
  if (hasForbiddenKeys(input)) return;
  const data = object(input);
  if (!data || data.schemaVersion !== 1) return;
  const scope = data.scope === 'overall' || data.scope === 'project' ? data.scope : undefined;
  const exportedAt = isoTimestamp(data.exportedAt);
  const originId = typeof data.originId === 'string' && hex16.test(data.originId) ? data.originId : undefined;
  if (!scope || !exportedAt || !originId || !Array.isArray(data.entries) || data.entries.length > maxEntries) return;

  let project: { projectKey: string; label: string } | undefined;
  if (data.project !== undefined) {
    const rawProject = object(data.project);
    const projectKey = typeof rawProject?.projectKey === 'string' && projectKeyPattern.test(rawProject.projectKey)
      ? rawProject.projectKey : undefined;
    const label = safeLabel(rawProject?.label);
    if (!projectKey || !label) return;
    project = { projectKey, label };
  }
  if (scope === 'project' && !project) return;

  const entries: PortableUsageEntry[] = [];
  for (const item of data.entries) {
    const parsed = parsePortableEntry(item);
    if (!parsed) return;
    entries.push(parsed);
  }

  let bucketFallbacks: PortableBucketFallback[] | undefined;
  if (data.bucketFallbacks !== undefined) {
    if (!Array.isArray(data.bucketFallbacks) || data.bucketFallbacks.length > maxEntries) return;
    bucketFallbacks = [];
    for (const item of data.bucketFallbacks) {
      const parsed = parseEntryBase(item);
      if (!parsed) return;
      bucketFallbacks.push(parsed);
    }
  }

  return {
    schemaVersion: 1,
    scope,
    exportedAt,
    originId,
    ...(project && { project }),
    entries,
    ...(bucketFallbacks && { bucketFallbacks }),
  };
}

export function sanitizeProjectSegment(label: string): string {
  const cleaned = label.trim().replace(/[/\\\0:\s]+/g, '_').slice(0, 80);
  return !cleaned || cleaned === '.' || cleaned === '..' ? 'project' : cleaned;
}

export function comparePortableEntries(left: PortableUsageEntry, right: PortableUsageEntry): number {
  return left.ownerAccountKey.localeCompare(right.ownerAccountKey)
    || left.provider.localeCompare(right.provider)
    || left.utcBucket.localeCompare(right.utcBucket)
    || left.model.localeCompare(right.model)
    || left.entryDigest.localeCompare(right.entryDigest);
}

export function comparePortableFallbacks(left: PortableBucketFallback, right: PortableBucketFallback): number {
  return left.ownerAccountKey.localeCompare(right.ownerAccountKey)
    || left.originId.localeCompare(right.originId)
    || left.provider.localeCompare(right.provider)
    || left.utcBucket.localeCompare(right.utcBucket)
    || left.model.localeCompare(right.model)
    || left.projectKey.localeCompare(right.projectKey);
}
