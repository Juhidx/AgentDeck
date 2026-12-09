import { realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { AnalyticsUtcHourIndexV1, CodexAnalyticsResume, ProviderAnalyticsSnapshot, UtcBucketAggregate } from '../../shared/analytics';
import { errorCode } from '../files';
import { codexHome } from '../paths';
import { listArchivedCodexRollouts, listCodexRollouts } from '../sources/codex-source';
import { addModelUsage, emptyUsageBucket, mergeUsageBucket } from './buckets';
import { IncrementalLogAnalyticsCollector, type AnalyticsLogRoot, type AnalyticsRefresh } from './collector';
import type { AnalyticsFileCheckpoint } from './index-schema';
import { AnalyticsIndexStore } from './index-store';
import { AnalyticsStateStore } from './state';
import { AnalyticsWorkerClient } from './worker-client';
import type { AnalyticsScannedFile, ScanCursor } from './worker-contract';

const maxFiles = 16_384;
const maxHours = 720;

interface CodexAnalyticsOptions {
  home?: string;
  state?: Pick<AnalyticsStateStore, 'handle'>;
  store?: AnalyticsIndexStore;
  worker?: Pick<AnalyticsWorkerClient, 'scan'>;
  clock?: () => number;
}

export class CodexAnalyticsCollector extends IncrementalLogAnalyticsCollector {
  private readonly home: string;
  private readonly state: Pick<AnalyticsStateStore, 'handle'>;
  private readonly worker: Pick<AnalyticsWorkerClient, 'scan'>;
  private readonly clock: () => number;

  constructor({ home = codexHome(), state = new AnalyticsStateStore(), store,
    worker = new AnalyticsWorkerClient(), clock = Date.now }: CodexAnalyticsOptions = {}) {
    super('codex', store);
    this.home = home;
    this.state = state;
    this.worker = worker;
    this.clock = clock;
  }

  protected async roots(signal: AbortSignal): Promise<readonly AnalyticsLogRoot[]> {
    let directory: string;
    try {
      directory = await realpath(this.home);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return [];
      throw error;
    }
    signal.throwIfAborted();
    return [{ directory, homeHash: await this.state.handle('home', directory) }];
  }

  protected async scanRoot(root: AnalyticsLogRoot, current: AnalyticsUtcHourIndexV1 | undefined,
    refresh: AnalyticsRefresh): Promise<AnalyticsUtcHourIndexV1 | undefined> {
    const { signal } = refresh;
    const [active, archived] = await Promise.all([
      listCodexRollouts(join(root.directory, 'sessions'), maxFiles + 1),
      listArchivedCodexRollouts(join(root.directory, 'archived_sessions'), maxFiles + 1),
    ]);
    signal.throwIfAborted();
    const bounded = active.length + archived.length > maxFiles;
    const files = await Promise.all(active.concat(archived).slice(0, maxFiles).map(async path => {
      const relativePath = relative(root.directory, path).replaceAll('\\', '/');
      return { relativePath, handle: await this.state.handle('file', `${root.homeHash}\0${relativePath}`) };
    }));
    const archivedHandles = new Set(files.slice(active.length).map(file => file.handle));
    const checkpoints: AnalyticsUtcHourIndexV1['files'] = bounded ? { ...current?.files } : {};
    const previous: Record<string, ScanCursor> = {};
    const decoderState: Record<string, CodexAnalyticsResume> = {};
    for (const { handle } of files) {
      const checkpoint = current?.files[handle];
      if (!checkpoint) continue;
      checkpoints[handle] = checkpoint;
      // Old count-only checkpoints have no decoded usage and need a backfill.
      if (!checkpoint.codex) continue;
      const { dev, ino, size, mtimeMs, byteOffset, discardingLine, content } = checkpoint;
      previous[handle] = { dev, ino, size, mtimeMs, byteOffset, ...(discardingLine && { discardingLine }), ...(content && { content }) };
      decoderState[handle] = checkpoint.codex;
    }

    let changed = Object.keys(checkpoints).length !== Object.keys(current?.files ?? {}).length;
    if (files.length > 0) {
      const result = await this.worker.scan({ root: root.directory, files, previous,
        codex: { previous: decoderState, ...(archivedHandles.size > 0 && { verifyCopies: true }) } },
        signal, progress => refresh.reportProgress(progress));
      for (const [handle, scanned] of Object.entries(result.files)) {
        if (!scanned.codex || (!scanned.reset && sameCursor(previous[handle], scanned.cursor))) continue;
        checkpoints[handle] = updateCheckpoint(checkpoints[handle], scanned, archivedHandles.has(handle));
        changed = true;
      }
    }
    if (!changed) return;
    return { schemaVersion: 1, provider: 'codex', homeHash: root.homeHash,
      updatedAt: new Date(this.clock()).toISOString(), files: checkpoints };
  }

  protected project(indices: readonly AnalyticsUtcHourIndexV1[]): ProviderAnalyticsSnapshot {
    const buckets: Record<string, UtcBucketAggregate> = {};
    let updatedAt: string | undefined;
    for (const index of indices) {
      if (!updatedAt || index.updatedAt > updatedAt) updatedAt = index.updatedAt;
      for (const file of distinctRollouts(Object.values(index.files))) {
        for (const [key, usage] of Object.entries(file.buckets)) mergeUsageBucket(buckets[key] ??= emptyUsageBucket(), usage);
      }
    }
    return {
      provider: 'codex', buckets, ...(updatedAt && { updatedAt }),
      capabilities: { tokens: true, costs: false, sessions: true, projects: false, content: false, branches: false, quotaHistory: false },
    };
  }
}

function* distinctRollouts(files: readonly AnalyticsFileCheckpoint[]): Iterable<AnalyticsFileCheckpoint> {
  const verified = new Map<string, AnalyticsFileCheckpoint>();
  for (const file of files) {
    if (!file.content?.digest) {
      yield file;
      continue;
    }
    const identity = `${file.size}:${file.content.digest}`;
    const previous = verified.get(identity);
    if (!previous || file.byteOffset > previous.byteOffset ||
        (file.byteOffset === previous.byteOffset && previous.archived && !file.archived)) verified.set(identity, file);
  }
  yield* verified.values();
}

function sameCursor(previous: ScanCursor | undefined, current: ScanCursor): boolean {
  return !!previous && previous.dev === current.dev && previous.ino === current.ino && previous.size === current.size &&
    previous.mtimeMs === current.mtimeMs && previous.byteOffset === current.byteOffset && previous.discardingLine === current.discardingLine &&
    previous.content?.offset === current.content?.offset && previous.content?.chain === current.content?.chain &&
    previous.content?.digest === current.content?.digest;
}

function updateCheckpoint(previous: AnalyticsFileCheckpoint | undefined, scanned: AnalyticsScannedFile,
  archived: boolean): AnalyticsFileCheckpoint {
  const baseline = !scanned.reset && previous?.codex ? previous : undefined;
  let granularity = baseline?.bucketGranularity ?? 'utc-hour';
  let buckets: Record<string, UtcBucketAggregate> = baseline ? structuredClone(baseline.buckets) : {};
  let firstUsage = Object.keys(buckets).length === 0;
  for (const usage of scanned.codex?.usage ?? []) {
    const key = usage.observedAt.slice(0, granularity === 'utc-hour' ? 13 : 10);
    const bucket = buckets[key] ??= emptyUsageBucket();
    const tokens = usage.inputTokens + usage.outputTokens;
    const turns = usage.startsTurn ? 1 : 0;
    bucket.sessions += firstUsage ? 1 : 0;
    bucket.turns += turns;
    bucket.inputTokens += usage.inputTokens;
    bucket.cacheReadTokens += usage.cacheReadTokens;
    bucket.outputTokens += usage.outputTokens;
    bucket.reasoningTokens = (bucket.reasoningTokens ?? 0) + usage.reasoningTokens;
    bucket.totalTokens += tokens;
    if (usage.model) addModelUsage(bucket, usage.model,
      { tokens, turns, costUsd: 0, ...(usage.effort && { effort: usage.effort }) });
    firstUsage = false;
  }
  if (granularity === 'utc-hour' && Object.keys(buckets).length > maxHours) {
    const daily: Record<string, UtcBucketAggregate> = {};
    for (const [hour, usage] of Object.entries(buckets)) mergeUsageBucket(daily[hour.slice(0, 10)] ??= emptyUsageBucket(), usage);
    buckets = daily;
    granularity = 'utc-day';
  }
  return { ...scanned.cursor, ...(archived && { archived: true }), codex: scanned.codex?.state ?? {}, bucketGranularity: granularity, buckets };
}
