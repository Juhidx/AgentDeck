import { realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { AnalyticsUtcHourIndexV1, CodexAnalyticsResume,
  ProviderAnalyticsSnapshot, SessionAnalyticsRow, UtcBucketAggregate } from '../../shared/analytics';
import { errorCode } from '../files';
import { codexHome } from '../paths';
import { listArchivedCodexRollouts, listCodexRollouts } from '../sources/codex-source';
import { addModelUsage, addPortableProjectUsage, addProjectUsage, emptyUsageBucket, mergeUsageBucket } from '../../shared/analytics-buckets';
import { collectCodexLineageProofs, verifiedForks } from './codex-lineage';
import type { CodexAnalyticsRecord } from './codex-usage';
import { IncrementalLogAnalyticsCollector, type AnalyticsLogRoot, type AnalyticsRefresh, type AnalyticsRootScan } from './collector';
import type { AnalyticsFileCheckpoint } from './index-schema';
import { AnalyticsIndexStore } from './index-store';
import { priceUsageTokens, PricingCatalog } from './pricing';
import { PricingOverrides } from './pricing-rates';
import { resolveGroupedProjectIdentity, type ProjectedProjectAttribution } from './project-identity';
import { AnalyticsStateStore } from './state';
import { AnalyticsWorkerClient } from './worker-client';
import { sameScanCursor, type AnalyticsScannedFile, type ScanCursor } from './worker-contract';

const maxFiles = 16_384;
const maxHours = 720;

interface CodexAnalyticsOptions {
  home?: string;
  state?: Pick<AnalyticsStateStore, 'handle' | 'preferences'>;
  store?: AnalyticsIndexStore;
  worker?: Pick<AnalyticsWorkerClient, 'scan'>;
  clock?: () => number;
  createPricing?: (overrides: string) => Pick<PricingCatalog, 'load' | 'resolve'>;
}

export class CodexAnalyticsCollector extends IncrementalLogAnalyticsCollector {
  private readonly home: string;
  private readonly state: NonNullable<CodexAnalyticsOptions['state']>;
  private readonly worker: Pick<AnalyticsWorkerClient, 'scan'>;
  private readonly ownedWorker: AnalyticsWorkerClient | undefined;
  private readonly clock: () => number;
  private readonly createPricing: NonNullable<CodexAnalyticsOptions['createPricing']>;

  constructor({ home = codexHome(), state = new AnalyticsStateStore(), store,
    worker, clock = Date.now,
    createPricing = overrides => new PricingCatalog(new PricingOverrides(overrides)) }: CodexAnalyticsOptions = {}) {
    super('codex', store);
    this.home = home;
    this.state = state;
    if (worker) {
      this.worker = worker;
    } else {
      this.ownedWorker = new AnalyticsWorkerClient();
      this.worker = this.ownedWorker;
    }
    this.clock = clock;
    this.createPricing = createPricing;
  }

  dispose(): void {
    this.ownedWorker?.dispose();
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
    refresh: AnalyticsRefresh): Promise<AnalyticsRootScan> {
    const { signal } = refresh;
    const [active, archived] = await Promise.all([
      listCodexRollouts(join(root.directory, 'sessions'), maxFiles + 1, true),
      listArchivedCodexRollouts(join(root.directory, 'archived_sessions'), maxFiles + 1),
    ]);
    signal.throwIfAborted();
    const bounded = active.length + archived.length > maxFiles;
    this.requireCompleteManifest(refresh, bounded);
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
      // Rebuild older V1 checkpoints to recover structure, pricing inputs, project attribution, and portable identity.
      if (!checkpoint.codex?.structure || !checkpoint.codex.pricingInputs || !checkpoint.codex.projectAttribution ||
          !checkpoint.codex.portableAttribution) continue;
      const { dev, ino, size, mtimeMs, byteOffset, discardingLine, content } = checkpoint;
      previous[handle] = { dev, ino, size, mtimeMs, byteOffset, ...(discardingLine && { discardingLine }), ...(content && { content }) };
      decoderState[handle] = checkpoint.codex;
    }

    let changed = Object.keys(checkpoints).length !== Object.keys(current?.files ?? {}).length;
    let budgetExhausted = false;
    if (files.length > 0) {
      const projectNamespace = await this.state.handle('home', 'Codex analytics project identity');
      const result = await this.worker.scan({ root: root.directory, files, previous,
        codex: { previous: decoderState, sessionNamespace: root.homeHash, projectNamespace,
          ...(archivedHandles.size > 0 && { verifyCopies: true }) } },
        signal, progress => refresh.reportProgress(progress));
      budgetExhausted = result.budgetExhausted;
      for (const [handle, scanned] of Object.entries(result.files)) {
        if (!scanned.codex || (!scanned.reset && sameCursor(previous[handle], scanned.cursor))) continue;
        checkpoints[handle] = updateCheckpoint(checkpoints[handle], scanned, archivedHandles.has(handle));
        changed = true;
      }
      if (await collectCodexLineageProofs(root.directory, files, checkpoints, this.worker, signal)) changed = true;
    }
    const checkpoint: AnalyticsUtcHourIndexV1 | undefined = changed ? { schemaVersion: 1, provider: 'codex', homeHash: root.homeHash,
      updatedAt: new Date(this.clock()).toISOString(), files: checkpoints } : undefined;
    return { checkpoint, budgetExhausted };
  }

  protected async project(indices: readonly AnalyticsUtcHourIndexV1[]): Promise<ProviderAnalyticsSnapshot> {
    const policy = { mode: 'strict' } as const;
    const { customModelPricingJson, projectGrouping } = await this.state.preferences();
    const pricing = this.createPricing(customModelPricingJson);
    await pricing.load();
    const [flatHandle, unattributedHandle] = await Promise.all([
      this.state.handle('project', 'Codex analytics all projects'),
      this.state.handle('project', 'Codex analytics unattributed'),
    ]);
    const bucketPrices = new WeakMap<UtcBucketAggregate, PricedBucket>();
    const priceBucket = (bucket: UtcBucketAggregate): PricedBucket => {
      const cached = bucketPrices.get(bucket);
      if (cached) return cached;
      let costUsd = 0;
      let pricedTokens = 0;
      const modelCosts = new Map<string, number>();
      for (const [model, usage] of Object.entries(bucket.byModel)) {
        if (!usage.pricingTokens) {
          modelCosts.set(model, 0);
          continue;
        }
        const priced = priceUsageTokens(usage.pricingTokens, pricing.resolve(model, policy));
        modelCosts.set(model, priced.costUsd);
        costUsd += priced.costUsd;
        pricedTokens += priced.pricedTokens;
      }
      const result: PricedBucket = { costUsd, pricedTokens, modelCosts };
      bucketPrices.set(bucket, result);
      return result;
    };
    const trackPortable = projectGrouping !== 'repo';
    const buckets: Record<string, UtcBucketAggregate> = {};
    const sessions = new Map<string, SessionAnalyticsRow>();
    let updatedAt: string | undefined;
    for (const index of indices) {
      if (!updatedAt || index.updatedAt > updatedAt) updatedAt = index.updatedAt;
      const verified = verifiedForks(index.files);
      for (const file of distinctRollouts(Object.values(index.files))) {
        const project = resolveGroupedProjectIdentity(file.codex?.project, projectGrouping, flatHandle, unattributedHandle);
        addBuckets(buckets, file.buckets, project, trackPortable, priceBucket);
        if (file.inheritedUsage && !verified.has(file)) addBuckets(buckets, file.inheritedUsage, project, trackPortable, priceBucket);
        addSession(sessions, file, project, trackPortable, priceBucket);
      }
    }
    let usd = 0;
    let pricedTokens = 0;
    let totalTokens = 0;
    for (const bucket of Object.values(buckets)) {
      usd += bucket.costUsd;
      pricedTokens += bucket.pricedTokens;
      totalTokens += bucket.totalTokens;
    }
    const apiEquivalentCost = { usd, pricedTokens, totalTokens, pricingCoverage: totalTokens === 0 ? 0 : pricedTokens / totalTokens };
    const sessionRows = [...sessions.values()].sort((left, right) => right.lastActiveAt.localeCompare(left.lastActiveAt) ||
      left.sessionKey.localeCompare(right.sessionKey));
    return {
      provider: 'codex', buckets, apiEquivalentCost, sessionRows, ...(updatedAt && { updatedAt }),
      capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    };
  }
}

function addProjectSlice(
  bucket: UtcBucketAggregate,
  project: ProjectedProjectAttribution,
  trackPortable: boolean,
  usage: UtcBucketAggregate,
  price: { costUsd: number; pricedTokens: number },
): void {
  addProjectUsage(bucket, project.display.handle, {
    label: project.display.label,
    ...(project.display.portableKey && { portableKey: project.display.portableKey }),
    tokens: usage.totalTokens,
    turns: usage.turns,
    ...price,
  });
  if (trackPortable) {
    addPortableProjectUsage(bucket, project.canonical.handle, {
      label: project.canonical.label,
      ...(project.canonical.portableKey && { portableKey: project.canonical.portableKey }),
      tokens: usage.totalTokens,
      turns: usage.turns,
      ...price,
    });
  }
}

interface PricedBucket {
  costUsd: number;
  pricedTokens: number;
  modelCosts: ReadonlyMap<string, number>;
}

function mergePricedBucket(destination: UtcBucketAggregate, source: UtcBucketAggregate, priced: PricedBucket): void {
  const previousCost = destination.costUsd;
  const previousPriced = destination.pricedTokens;
  const previousModelCosts = new Map<string, number>();
  for (const model of Object.keys(source.byModel)) {
    if (Object.hasOwn(destination.byModel, model)) {
      previousModelCosts.set(model, destination.byModel[model]!.costUsd);
    }
  }
  mergeUsageBucket(destination, source);
  destination.costUsd = previousCost + priced.costUsd;
  destination.pricedTokens = previousPriced + priced.pricedTokens;
  for (const model of Object.keys(source.byModel)) {
    if (Object.hasOwn(destination.byModel, model)) {
      destination.byModel[model]!.costUsd = (previousModelCosts.get(model) ?? 0) + (priced.modelCosts.get(model) ?? 0);
    }
  }
}

function addSession(sessions: Map<string, SessionAnalyticsRow>, file: AnalyticsFileCheckpoint,
  project: ProjectedProjectAttribution, trackPortable: boolean,
  priceBucket: (bucket: UtcBucketAggregate) => PricedBucket): void {
  const lineage = file.codex?.lineage;
  const lastActiveAt = file.codex?.structure?.lastActiveAt;
  if (!lineage?.session || !lineage.startedAt || !lastActiveAt) return;
  const { session: sessionKey, portableSession, role = 'unknown', startedAt, parent: parentSessionKey } = lineage;
  const row = sessions.get(sessionKey) ?? {
    sessionKey,
    ...(lineage.portableOwner && { portableOwner: lineage.portableOwner }),
    ...(portableSession && { portableSessionDigest: portableSession }),
    role,
    startedAt,
    lastActiveAt,
    usage: emptyUsageBucket(),
    ...(parentSessionKey && { parentSessionKey }),
  };
  if (portableSession && !row.portableSessionDigest) row.portableSessionDigest = portableSession;
  if (row.portableOwner !== lineage.portableOwner) delete row.portableOwner;
  if (row.role !== role) row.role = 'unknown';
  if (row.parentSessionKey !== parentSessionKey) delete row.parentSessionKey;
  if (row.startedAt > startedAt) row.startedAt = startedAt;
  if (row.lastActiveAt < lastActiveAt) row.lastActiveAt = lastActiveAt;
  for (const [timeKey, bucket] of Object.entries(file.buckets)) {
    const priced = priceBucket(bucket);
    mergePricedBucket(row.usage, bucket, priced);
    const byBucket = (row.usageByUtcBucket ??= {});
    const targetBucket = byBucket[timeKey] ??= emptyUsageBucket();
    mergePricedBucket(targetBucket, bucket, priced);
    if (bucket.totalTokens > 0 || bucket.turns > 0) {
      const price = { costUsd: priced.costUsd, pricedTokens: priced.pricedTokens };
      addProjectSlice(row.usage, project, trackPortable, bucket, price);
      addProjectSlice(targetBucket, project, trackPortable, bucket, price);
    }
  }
  sessions.set(sessionKey, row);
}

function addBuckets(target: Record<string, UtcBucketAggregate>, source: Record<string, UtcBucketAggregate>,
  project: ProjectedProjectAttribution, trackPortable: boolean,
  priceBucket: (bucket: UtcBucketAggregate) => PricedBucket): void {
  for (const [key, usage] of Object.entries(source)) {
    const destination = target[key] ??= emptyUsageBucket();
    const priced = priceBucket(usage);
    mergePricedBucket(destination, usage, priced);
    if (usage.totalTokens > 0 || usage.turns > 0) {
      addProjectSlice(destination, project, trackPortable, usage, { costUsd: priced.costUsd, pricedTokens: priced.pricedTokens });
    }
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
  return !!previous && sameScanCursor(previous, current) &&
    previous.content?.offset === current.content?.offset && previous.content?.chain === current.content?.chain &&
    previous.content?.digest === current.content?.digest;
}

function updateCheckpoint(previous: AnalyticsFileCheckpoint | undefined, scanned: AnalyticsScannedFile,
  archived: boolean): AnalyticsFileCheckpoint {
  const baseline = !scanned.reset && previous?.codex?.structure && previous.codex.pricingInputs &&
    previous.codex.projectAttribution && previous.codex.portableAttribution ? previous : undefined;
  let granularity = baseline?.bucketGranularity ?? 'utc-hour';
  let buckets: Record<string, UtcBucketAggregate> = baseline ? structuredClone(baseline.buckets) : {};
  let inheritedUsage: Record<string, UtcBucketAggregate> = structuredClone(baseline?.inheritedUsage ?? {});
  let firstUsage = Object.keys(buckets).length === 0;
  for (const event of scanned.codex?.records ?? []) {
    const key = event.observedAt.slice(0, granularity === 'utc-hour' ? 13 : 10);
    const target = event.inherited ? inheritedUsage : buckets;
    addRecord(target[key] ??= emptyUsageBucket(), event);
    if (!event.inherited && firstUsage) {
      target[key].sessions++;
      firstUsage = false;
    }
  }
  if (granularity === 'utc-hour' && new Set([...Object.keys(buckets), ...Object.keys(inheritedUsage)]).size > maxHours) {
    buckets = dailyBuckets(buckets);
    inheritedUsage = dailyBuckets(inheritedUsage);
    granularity = 'utc-day';
  }
  return { ...scanned.cursor, ...(archived && { archived: true }),
    codex: { ...scanned.codex?.state, pricingInputs: true, projectAttribution: true, portableAttribution: true },
    bucketGranularity: granularity, buckets,
    ...(Object.keys(inheritedUsage).length > 0 && { inheritedUsage }), ...(baseline?.codexProofs && { codexProofs: baseline.codexProofs }) };
}

function addRecord(bucket: UtcBucketAggregate, usage: CodexAnalyticsRecord): void {
  if (usage.kind !== 'usage') {
    if (usage.kind === 'compaction') {
      bucket.compactions = (bucket.compactions ?? 0) + 1;
      return;
    }
    bucket.toolCalls = (bucket.toolCalls ?? 0) + 1;
    if (usage.kind === 'patch') bucket.patchCalls = (bucket.patchCalls ?? 0) + 1;
    if (usage.afterPatch) bucket.postPatchToolCalls = (bucket.postPatchToolCalls ?? 0) + 1;
    return;
  }
  const tokens = usage.inputTokens + usage.outputTokens;
  const turns = usage.startsTurn ? 1 : 0;
  bucket.turns += turns;
  bucket.inputTokens += usage.inputTokens;
  bucket.cacheReadTokens += usage.cacheReadTokens;
  bucket.outputTokens += usage.outputTokens;
  bucket.reasoningTokens = (bucket.reasoningTokens ?? 0) + usage.reasoningTokens;
  bucket.totalTokens += tokens;
  if (usage.model) addModelUsage(bucket, usage.model,
    { tokens, turns, costUsd: 0, ...(usage.effort && { effort: usage.effort }),
      pricingTokens: { freshInput: usage.freshInputTokens, cacheRead: usage.cacheReadTokens, output: usage.outputTokens } });
}

function dailyBuckets(hourly: Record<string, UtcBucketAggregate>): Record<string, UtcBucketAggregate> {
  const daily: Record<string, UtcBucketAggregate> = {};
  for (const [hour, usage] of Object.entries(hourly)) mergeUsageBucket(daily[hour.slice(0, 10)] ??= emptyUsageBucket(), usage);
  return daily;
}
