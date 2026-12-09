import { realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import type { AnalyticsUtcHourIndexV1, ClaudeIndexedUsage, ProviderAnalyticsSnapshot, SessionAnalyticsRow,
  UtcBucketAggregate } from '../../shared/analytics';
import { errorCode } from '../files';
import { claudeHomes } from '../paths';
import { claudeTranscriptPaths } from '../sources/claude-source';
import { addModelUsage, emptyUsageBucket } from './buckets';
import { IncrementalLogAnalyticsCollector, type AnalyticsLogRoot, type AnalyticsRefresh } from './collector';
import type { AnalyticsFileCheckpoint } from './index-schema';
import type { AnalyticsIndexStore } from './index-store';
import { PricingCatalog, projectUsagePrices } from './pricing';
import { PricingOverrides } from './pricing-rates';
import { AnalyticsStateStore } from './state';
import { AnalyticsWorkerClient } from './worker-client';
import type { AnalyticsScanFile, ScanCursor } from './worker-contract';

const maxFiles = 16_384;
const maxHours = 720;

interface ClaudeAnalyticsOptions {
  homes?: () => readonly string[];
  state?: Pick<AnalyticsStateStore, 'handle' | 'preferences'>;
  store?: AnalyticsIndexStore;
  worker?: Pick<AnalyticsWorkerClient, 'scan'>;
  clock?: () => number;
  createPricing?: (overrides: string) => Pick<PricingCatalog, 'load' | 'resolve'>;
}

export class ClaudeAnalyticsCollector extends IncrementalLogAnalyticsCollector {
  private readonly state: NonNullable<ClaudeAnalyticsOptions['state']>;
  private readonly worker: NonNullable<ClaudeAnalyticsOptions['worker']>;

  constructor(private readonly options: ClaudeAnalyticsOptions = {}) {
    super('claude', options.store);
    this.state = options.state ?? new AnalyticsStateStore();
    this.worker = options.worker ?? new AnalyticsWorkerClient();
  }

  protected async roots(signal: AbortSignal): Promise<readonly AnalyticsLogRoot[]> {
    const roots = new Map<string, AnalyticsLogRoot>();
    for (const home of (this.options.homes ?? claudeHomes)()) {
      signal.throwIfAborted();
      try {
        const directory = await realpath(home);
        const homeHash = await this.state.handle('home', directory);
        roots.set(homeHash, { directory, homeHash });
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
    }
    return [...roots.values()];
  }

  protected async scanRoot(root: AnalyticsLogRoot, current: AnalyticsUtcHourIndexV1 | undefined,
    refresh: AnalyticsRefresh): Promise<AnalyticsUtcHourIndexV1 | undefined> {
    const { signal } = refresh;
    const files: AnalyticsScanFile[] = [];
    let bounded = false;
    for await (const path of claudeTranscriptPaths(root.directory, true)) {
      signal.throwIfAborted();
      if (files.length === maxFiles) {
        bounded = true;
        break;
      }
      const relativePath = relative(root.directory, path).replaceAll('\\', '/');
      const handle = await this.state.handle('file', `${root.homeHash}\0${relativePath}`);
      files.push({ relativePath, handle });
    }
    const checkpoints: AnalyticsUtcHourIndexV1['files'] = bounded ? { ...current?.files } : {};
    const previous: Record<string, ScanCursor> = {};
    for (const { handle } of files) {
      const file = current?.files[handle];
      if (!file) continue;
      checkpoints[handle] = file;
      if (file.claudeUsage) {
        const { dev, ino, size, mtimeMs, byteOffset, discardingLine } = file;
        previous[handle] = { dev, ino, size, mtimeMs, byteOffset, ...(discardingLine && { discardingLine }) };
      }
    }

    let changed = Object.keys(checkpoints).length !== Object.keys(current?.files ?? {}).length;
    if (files.length) {
      const identityNamespace = await this.state.handle('home', 'Claude analytics usage identities');
      const result = await this.worker.scan({ root: root.directory, files, previous, claude: { identityNamespace } },
        signal, progress => refresh.reportProgress(progress));
      for (const [handle, scanned] of Object.entries(result.files)) {
        if (!scanned.claude) continue;
        const before = previous[handle];
        const cursor = scanned.cursor;
        if (before && !scanned.reset && sameCursor(before, cursor)) continue;
        const rows = new Map<string, ClaudeIndexedUsage>();
        for (const row of scanned.reset ? [] : checkpoints[handle]?.claudeUsage ?? []) retainRow(rows, row);
        for (const row of scanned.claude) retainRow(rows, row);
        const claudeUsage = [...rows.values()];
        const hours = new Set(claudeUsage.map(row => row.observedAt.slice(0, 13)));
        checkpoints[handle] = { ...cursor, claudeUsage, buckets: {}, bucketGranularity: hours.size > maxHours ? 'utc-day' : 'utc-hour' };
        changed = true;
      }
    }
    if (!changed) return;
    return { schemaVersion: 1, provider: this.provider, homeHash: root.homeHash,
      updatedAt: new Date((this.options.clock ?? Date.now)()).toISOString(), files: checkpoints };
  }

  protected async project(indices: readonly AnalyticsUtcHourIndexV1[]): Promise<ProviderAnalyticsSnapshot> {
    const { customModelPricingJson, claudePricingBackend } = await this.state.preferences();
    const pricing = this.options.createPricing?.(customModelPricingJson) ?? new PricingCatalog(new PricingOverrides(customModelPricingJson));
    await pricing.load();
    const { buckets, sessionRows } = projectClaudeUsage(indices);
    const policy = { mode: 'estimated', backend: claudePricingBackend } as const;
    const apiEquivalentCost = projectUsagePrices(Object.values(buckets), pricing, policy);
    projectUsagePrices(sessionRows.map(row => row.usage), pricing, policy);
    const updatedAt = indices.map(index => index.updatedAt).sort().at(-1);
    return {
      provider: 'claude', buckets, sessionRows, apiEquivalentCost, ...(updatedAt && { updatedAt }),
      capabilities: { tokens: true, costs: true, sessions: true, projects: false, content: false, branches: false, quotaHistory: false },
    };
  }
}

function sameCursor(previous: ScanCursor, current: ScanCursor): boolean {
  return previous.dev === current.dev && previous.ino === current.ino && previous.size === current.size &&
    previous.mtimeMs === current.mtimeMs && previous.byteOffset === current.byteOffset && previous.discardingLine === current.discardingLine;
}

function usageTotal(row: ClaudeIndexedUsage): number {
  return row.tokens.reduce((sum, count) => sum + count, 0);
}

function rowKey(row: ClaudeIndexedUsage, request = row.request): string {
  return `${row.message}:${request ?? ''}`;
}

function retainRow(rows: Map<string, ClaudeIndexedUsage>, row: ClaudeIndexedUsage, key = rowKey(row)): boolean {
  const previous = rows.get(key);
  if (previous) {
    const difference = usageTotal(row) - usageTotal(previous);
    if (difference < 0 || (difference === 0 && row.observedAt >= previous.observedAt)) return false;
  }
  rows.set(key, row);
  return true;
}

function* transcriptCheckpoints(indices: readonly AnalyticsUtcHourIndexV1[]): Iterable<AnalyticsFileCheckpoint> {
  for (const index of indices) yield* Object.values(index.files);
}

function projectClaudeUsage(indices: readonly AnalyticsUtcHourIndexV1[]) {
  const knownRequests = new Map<string, string | null>();
  const canonical = new Map<string, ClaudeIndexedUsage>();
  const timeKeys = new Map<string, string>();
  for (const file of transcriptCheckpoints(indices)) {
    for (const row of file.claudeUsage ?? []) {
      if (!row.request) continue;
      const known = knownRequests.get(row.message);
      if (known === undefined) knownRequests.set(row.message, row.request);
      else if (known !== row.request) knownRequests.set(row.message, null);
    }
  }
  for (const file of transcriptCheckpoints(indices)) {
    for (const row of file.claudeUsage ?? []) {
      const key = rowKey(row, row.request ?? knownRequests.get(row.message) ?? undefined);
      if (retainRow(canonical, row, key)) {
        timeKeys.set(key, row.observedAt.slice(0, file.bucketGranularity === 'utc-hour' ? 13 : 10));
      }
    }
  }

  const buckets: Record<string, UtcBucketAggregate> = {};
  const sessions = new Map<string, { row: SessionAnalyticsRow; firstBucket: UtcBucketAggregate }>();
  for (const [key, usage] of canonical) {
    const timeKey = timeKeys.get(key) ?? usage.observedAt.slice(0, 13);
    const bucket = buckets[timeKey] ??= emptyUsageBucket();
    addUsage(bucket, usage);
    if (!usage.session) continue;
    const current = sessions.get(usage.session) ?? {
      row: { sessionKey: usage.session, role: 'unknown', startedAt: usage.observedAt, lastActiveAt: usage.observedAt, usage: emptyUsageBucket() },
      firstBucket: bucket,
    };
    if (usage.observedAt < current.row.startedAt) {
      current.row.startedAt = usage.observedAt;
      current.firstBucket = bucket;
    }
    if (usage.observedAt > current.row.lastActiveAt) current.row.lastActiveAt = usage.observedAt;
    addUsage(current.row.usage, usage);
    sessions.set(usage.session, current);
  }
  const sessionRows: SessionAnalyticsRow[] = [];
  for (const { row, firstBucket } of sessions.values()) {
    firstBucket.sessions++;
    row.usage.sessions = 1;
    sessionRows.push(row);
  }
  sessionRows.sort((left, right) => right.lastActiveAt.localeCompare(left.lastActiveAt) || left.sessionKey.localeCompare(right.sessionKey));
  return { buckets, sessionRows };
}

function addUsage(bucket: UtcBucketAggregate, usage: ClaudeIndexedUsage): void {
  const [freshInput, cacheRead, output, cacheWrite5m, cacheWrite1h, unknownWrite] = usage.tokens;
  const tokens = usageTotal(usage);
  bucket.turns++;
  bucket.inputTokens += freshInput;
  bucket.cacheReadTokens += cacheRead;
  bucket.outputTokens += output;
  bucket.cacheWrite5mTokens = (bucket.cacheWrite5mTokens ?? 0) + cacheWrite5m;
  bucket.cacheWrite1hTokens = (bucket.cacheWrite1hTokens ?? 0) + cacheWrite1h;
  if (unknownWrite) bucket.cacheWriteUnknownTokens = (bucket.cacheWriteUnknownTokens ?? 0) + unknownWrite;
  bucket.totalTokens += tokens;
  if (usage.model) addModelUsage(bucket, usage.model,
    { tokens, turns: 1, costUsd: 0, pricingTokens: { freshInput, cacheRead, output, cacheWrite5m, cacheWrite1h } });
}
