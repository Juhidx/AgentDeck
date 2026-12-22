import { realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import type { AnalyticsPreferences, AnalyticsUtcHourIndexV1, ClaudeIndexedInput, ClaudeIndexedUsage, ClaudeProjectAttribution,
  ProviderAnalyticsSnapshot, SessionAnalyticsRow, UtcBucketAggregate } from '../../shared/analytics';
import { errorCode } from '../files';
import { claudeHomes } from '../paths';
import { claudeTranscriptPaths } from '../sources/claude-source';
import { addModelUsage, addPortableProjectUsage, addProjectUsage, emptyUsageBucket } from '../../shared/analytics-buckets';
import { ClaudeTurns } from './claude-turns';
import { ClaudeAttribution } from './claude-attribution';
import { ClaudeContentProjection, mergeClaudeOutput, preferredClaudeInput } from './claude-content';
import { claudeUsageIdentityNamespace, maxClaudeTranscriptFiles } from './claude-identities';
import { IncrementalLogAnalyticsCollector, type AnalyticsLogRoot, type AnalyticsRefresh, type AnalyticsRootScan } from './collector';
import type { AnalyticsFileCheckpoint } from './index-schema';
import type { AnalyticsIndexStore } from './index-store';
import { PricingCatalog, type PricingResolution, type PricingTokens, priceUsageTokens } from './pricing';
import { PricingOverrides } from './pricing-rates';
import { resolveGroupedProjectIdentity } from './project-identity';
import { AnalyticsStateStore } from './state';
import { AnalyticsWorkerClient } from './worker-client';
import { sameScanCursor, type AnalyticsScanFile, type AnalyticsScannedFile, type ScanCursor } from './worker-contract';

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
  private readonly ownedWorker: AnalyticsWorkerClient | undefined;

  constructor(private readonly options: ClaudeAnalyticsOptions = {}) {
    super('claude', options.store);
    this.state = options.state ?? new AnalyticsStateStore();
    if (options.worker) {
      this.worker = options.worker;
    } else {
      this.ownedWorker = new AnalyticsWorkerClient();
      this.worker = this.ownedWorker;
    }
  }

  dispose(): void {
    this.ownedWorker?.dispose();
  }

  protected async roots(signal: AbortSignal): Promise<readonly AnalyticsLogRoot[]> {
    const homes = (this.options.homes ?? claudeHomes)();
    signal.throwIfAborted();
    const resolved = await Promise.all(homes.map(async home => {
      try {
        const directory = await realpath(home);
        const homeHash = await this.state.handle('home', directory);
        return { directory, homeHash };
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
        return undefined;
      }
    }));
    signal.throwIfAborted();
    const roots = new Map<string, AnalyticsLogRoot>();
    for (const root of resolved) {
      if (root) roots.set(root.homeHash, root);
    }
    return [...roots.values()];
  }

  protected async scanRoot(root: AnalyticsLogRoot, current: AnalyticsUtcHourIndexV1 | undefined,
    refresh: AnalyticsRefresh): Promise<AnalyticsRootScan> {
    const { signal } = refresh;
    const { enableContentAnalysis, showCostliestTurns } = await this.state.preferences();
    const files: AnalyticsScanFile[] = [];
    let bounded = false;
    for await (const path of claudeTranscriptPaths(root.directory, true)) {
      signal.throwIfAborted();
      if (files.length === maxClaudeTranscriptFiles) {
        bounded = true;
        break;
      }
      const relativePath = relative(root.directory, path).replaceAll('\\', '/');
      const handle = await this.state.handle('file', `${root.homeHash}\0${relativePath}`);
      files.push({ relativePath, handle });
    }
    this.requireCompleteManifest(refresh, bounded);
    const checkpoints: AnalyticsUtcHourIndexV1['files'] = bounded ? { ...current?.files } : {};
    const previous: Record<string, ScanCursor> = {};
    for (const { handle } of files) {
      const file = current?.files[handle];
      if (!file) continue;
      checkpoints[handle] = file;
      if (file.claudeUsage && file.claudeProjects && file.claudeAttribution && file.claudePortableAttribution &&
          (!showCostliestTurns || file.claudeTurn !== undefined) && (!enableContentAnalysis || file.claudeInputs)) {
        const { dev, ino, size, mtimeMs, byteOffset, discardingLine } = file;
        previous[handle] = { dev, ino, size, mtimeMs, byteOffset, ...(showCostliestTurns && { claudeTurn: file.claudeTurn ?? null }), ...(discardingLine && { discardingLine }) };
      }
    }

    let changed = Object.keys(checkpoints).length !== Object.keys(current?.files ?? {}).length;
    let budgetExhausted = false;
    if (files.length) {
      const identityNamespace = await this.state.handle('home', claudeUsageIdentityNamespace);
      const result = await this.worker.scan({ root: root.directory, files, previous,
        claude: { identityNamespace, ...(showCostliestTurns && { trackTurns: true }), ...(enableContentAnalysis && { analyzeContent: true }) } },
        signal, progress => refresh.reportProgress(progress));
      budgetExhausted = result.budgetExhausted;
      for (const [handle, scanned] of Object.entries(result.files)) {
        if (!scanned.claude) continue;
        const before = previous[handle];
        const cursor = scanned.cursor;
        if (before && !scanned.reset && sameScanCursor(before, cursor)) continue;
        const existing = checkpoints[handle];
        const baseline = (before && !scanned.reset) ||
          canBackfill(existing, cursor, scanned.claude) ? existing : undefined;
        checkpoints[handle] = updateClaudeCheckpoint(cursor, scanned.claude, baseline);
        changed = true;
      }
    }
    const checkpoint: AnalyticsUtcHourIndexV1 | undefined = changed ? { schemaVersion: 1, provider: this.provider, homeHash: root.homeHash,
      updatedAt: new Date((this.options.clock ?? Date.now)()).toISOString(), files: checkpoints } : undefined;
    return { checkpoint, budgetExhausted };
  }

  protected async project(indices: readonly AnalyticsUtcHourIndexV1[]): Promise<ProviderAnalyticsSnapshot> {
    const { customModelPricingJson, claudePricingBackend, projectGrouping,
      enableContentAnalysis, calibrateContentFigures, showCostliestTurns } = await this.state.preferences();
    const pricing = this.options.createPricing?.(customModelPricingJson) ?? new PricingCatalog(new PricingOverrides(customModelPricingJson));
    await pricing.load();
    const policy = { mode: 'estimated', backend: claudePricingBackend } as const;
    const [flatHandle, unattributedHandle] = await Promise.all([
      this.state.handle('project', 'Claude analytics all projects'), this.state.handle('project', 'Claude analytics unattributed'),
    ]);
    const { buckets, sessionRows, claudeTurns, branchRows, workflowRows, contentAttribution, apiEquivalentCost } = projectClaudeUsage(indices, {
      projectGrouping,
      flatHandle,
      unattributedHandle,
      resolveModel: model => pricing.resolve(model, policy),
      showCostliestTurns,
      enableContentAnalysis,
      calibrateContentFigures,
    });
    const updatedAt = indices.map(index => index.updatedAt).sort().at(-1);
    return {
      provider: 'claude', buckets, sessionRows, branchRows, workflowRows, apiEquivalentCost, ...(updatedAt && { updatedAt }),
      ...(contentAttribution && { contentAttribution }), ...(claudeTurns && { claudeTurns }),
      capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: enableContentAnalysis,
        branches: true, quotaHistory: false },
    };
  }
}

function canBackfill(file: AnalyticsFileCheckpoint | undefined, cursor: ScanCursor,
  scanned: NonNullable<AnalyticsScannedFile['claude']>): boolean {
  // Retain totals while a bounded opt-in pass adds evidence to the same transcript.
  if (!file?.claudeAttribution || !file.claudePortableAttribution) return false;
  const needsEvidence = (scanned.inputs && !file.claudeInputs) ||
    (scanned.turn !== undefined && file.claudeTurn === undefined);
  return needsEvidence &&
    file.dev === cursor.dev && file.ino === cursor.ino &&
    (cursor.size > file.size || (cursor.size === file.size && cursor.mtimeMs === file.mtimeMs));
}

function updateClaudeCheckpoint(cursor: ScanCursor, scanned: NonNullable<AnalyticsScannedFile['claude']>,
  baseline?: AnalyticsFileCheckpoint): AnalyticsFileCheckpoint {
  const rows = new Map<string, ClaudeIndexedUsage>();
  for (const row of baseline?.claudeUsage ?? []) {
    if (scanned.inputs || !row.outputContent) retainRow(rows, row);
    else {
      const { outputContent: _outputContent, ...usage } = row;
      retainRow(rows, usage);
    }
  }
  for (const row of scanned.records) {
    const key = rowKey(row);
    const outputContent = mergeClaudeOutput(rows.get(key)?.outputContent, row.outputContent);
    retainRow(rows, row, key);
    const canonical = rows.get(key);
    if (!canonical) continue;
    const turn = !canonical.turn && row.turn && canonical.session === row.session && canonical.observedAt === row.observedAt
      ? row.turn : undefined;
    if (turn || outputContent) rows.set(key, { ...canonical, ...(turn && { turn }), ...(outputContent && { outputContent }) });
  }
  const claudeUsage = [...rows.values()];
  const projects = { ...baseline?.claudeProjects, ...scanned.projects };
  const claudeProjects: Record<string, ClaudeProjectAttribution> = {};
  const hours = new Set<string>();
  for (const row of claudeUsage) {
    hours.add(row.observedAt.slice(0, 13));
    const attribution = row.project && projects[row.project];
    if (row.project && attribution) claudeProjects[row.project] = attribution;
  }
  const claudeInputs = scanned.inputs && mergeInputs(baseline?.claudeInputs ?? [], scanned.inputs);
  return { ...cursor, claudeUsage, claudeProjects, claudeAttribution: true, claudePortableAttribution: true,
    ...(scanned.turn !== undefined && { claudeTurn: scanned.turn }),
    ...(claudeInputs && { claudeInputs }),
    buckets: {}, bucketGranularity: hours.size > maxHours ? 'utc-day' : 'utc-hour' };
}

function mergeInputs(previous: readonly ClaudeIndexedInput[], current: readonly ClaudeIndexedInput[]): readonly ClaudeIndexedInput[] {
  const inputs = new Map(previous.map(input => [input.event, input]));
  for (const input of current) inputs.set(input.event, preferredClaudeInput(inputs.get(input.event), input));
  return [...inputs.values()];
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

interface ClaudeProjectOptions {
  projectGrouping: AnalyticsPreferences['projectGrouping'];
  flatHandle: string;
  unattributedHandle: string;
  enableContentAnalysis: boolean;
  showCostliestTurns: boolean;
  calibrateContentFigures: boolean;
  resolveModel(model: string): PricingResolution;
}

function projectClaudeUsage(indices: readonly AnalyticsUtcHourIndexV1[], options: ClaudeProjectOptions) {
  const knownRequests = new Map<string, string | null>();
  const canonical = new Map<string, ClaudeIndexedUsage>();
  const locations = new Map<string, { timeKey: string; project?: ClaudeProjectAttribution; analyzedContent: boolean }>();
  const attribution = new ClaudeAttribution();
  const turns = options.showCostliestTurns ? new ClaudeTurns() : undefined;
  const content = options.enableContentAnalysis ? new ClaudeContentProjection() : undefined;
  for (const file of transcriptCheckpoints(indices)) {
    for (const row of file.claudeUsage ?? []) {
      if (!row.request) continue;
      const known = knownRequests.get(row.message);
      if (known === undefined) knownRequests.set(row.message, row.request);
      else if (known !== row.request) knownRequests.set(row.message, null);
    }
  }
  for (const file of transcriptCheckpoints(indices)) {
    const keyLength = file.bucketGranularity === 'utc-hour' ? 13 : 10;
    // A partial backfill can still carry billed rows from before content analysis was enabled.
    const analyzedContent = file.claudeInputs !== undefined && file.byteOffset === file.size;
    if (content && analyzedContent) {
      for (const input of file.claudeInputs ?? []) content.recordInput(input, input.observedAt.slice(0, keyLength));
    }
    for (const row of file.claudeUsage ?? []) {
      const key = rowKey(row, row.request ?? knownRequests.get(row.message) ?? undefined);
      attribution.recordWorkflow(key, row.workflow);
      if (analyzedContent) content?.recordOutput(key, row.outputContent);
      if (retainRow(canonical, row, key)) {
        const project = row.project ? file.claudeProjects?.[row.project] : undefined;
        locations.set(key, { timeKey: row.observedAt.slice(0, keyLength), analyzedContent,
          ...(project && { project }) });
      }
    }
  }

  const trackPortable = options.projectGrouping !== 'repo';
  const buckets: Record<string, UtcBucketAggregate> = {};
  const sessions = new Map<string, { row: SessionAnalyticsRow; firstBucket: UtcBucketAggregate }>();
  for (const [key, usage] of canonical) {
    const location = locations.get(key);
    const timeKey = location?.timeKey ?? usage.observedAt.slice(0, 13);
    const bucket = buckets[timeKey] ??= emptyUsageBucket();
    const projectSource = usage.project && location?.project
      ? { handle: usage.project, ...location.project }
      : undefined;
    const project = resolveGroupedProjectIdentity(
      projectSource,
      options.projectGrouping,
      options.flatHandle,
      options.unattributedHandle,
    );
    const resolution = usage.model ? options.resolveModel(usage.model) : { source: 'unpriced' } as const;
    const rowPricingTokens = pricingTokens(usage);
    const price = priceUsageTokens(rowPricingTokens, resolution);
    turns?.add(usage, resolution, price);
    const tokens = usageTotal(usage);
    const projectUsage = {
      label: project.display.label,
      ...(project.display.portableKey && { portableKey: project.display.portableKey }),
      tokens,
      turns: 1,
      ...price,
    };
    const canonicalProjectUsage = trackPortable
      ? {
        label: project.canonical.label,
        ...(project.canonical.portableKey && { portableKey: project.canonical.portableKey }),
        tokens,
        turns: 1,
        ...price,
      }
      : undefined;
    addUsage(bucket, usage, rowPricingTokens, price);
    addProjectUsage(bucket, project.display.handle, projectUsage);
    if (canonicalProjectUsage) addPortableProjectUsage(bucket, project.canonical.handle, canonicalProjectUsage);
    attribution.add(key, usage, projectUsage, location?.project);
    if (location?.analyzedContent) {
      const [freshInput, cacheRead, output, write5m, write1h, writeUnknown] = usage.tokens;
      content?.addBilled(key, timeKey, freshInput + cacheRead + write5m + write1h + writeUnknown, output);
    }
    if (!usage.session) continue;
    const current = sessions.get(usage.session) ?? {
      row: {
        sessionKey: usage.session,
        ...(usage.portableOwner && { portableOwner: usage.portableOwner }),
        ...(usage.portableSession && { portableSessionDigest: usage.portableSession }),
        role: 'unknown',
        startedAt: usage.observedAt,
        lastActiveAt: usage.observedAt,
        usage: emptyUsageBucket(),
      },
      firstBucket: bucket,
    };
    if (current.row.portableOwner !== usage.portableOwner) delete current.row.portableOwner;
    if (usage.portableSession && !current.row.portableSessionDigest) {
      current.row.portableSessionDigest = usage.portableSession;
    }
    if (usage.observedAt < current.row.startedAt) {
      current.row.startedAt = usage.observedAt;
      current.firstBucket = bucket;
    }
    if (usage.observedAt > current.row.lastActiveAt) current.row.lastActiveAt = usage.observedAt;
    addUsage(current.row.usage, usage, rowPricingTokens, price);
    addProjectUsage(current.row.usage, project.display.handle, projectUsage);
    if (canonicalProjectUsage) addPortableProjectUsage(current.row.usage, project.canonical.handle, canonicalProjectUsage);
    const byBucket = (current.row.usageByUtcBucket ??= {});
    const sessionBucket = byBucket[timeKey] ??= emptyUsageBucket();
    addUsage(sessionBucket, usage, rowPricingTokens, price);
    addProjectUsage(sessionBucket, project.display.handle, projectUsage);
    if (canonicalProjectUsage) addPortableProjectUsage(sessionBucket, project.canonical.handle, canonicalProjectUsage);
    sessions.set(usage.session, current);
  }
  const sessionRows: SessionAnalyticsRow[] = [];
  for (const { row, firstBucket } of sessions.values()) {
    firstBucket.sessions++;
    row.usage.sessions = 1;
    sessionRows.push(row);
  }
  sessionRows.sort((left, right) => right.lastActiveAt.localeCompare(left.lastActiveAt) || left.sessionKey.localeCompare(right.sessionKey));
  let usd = 0;
  let pricedTokens = 0;
  let totalTokens = 0;
  for (const bucket of Object.values(buckets)) {
    usd += bucket.costUsd;
    pricedTokens += bucket.pricedTokens;
    totalTokens += bucket.totalTokens;
  }
  const apiEquivalentCost = {
    usd,
    pricedTokens,
    totalTokens,
    pricingCoverage: totalTokens === 0 ? 0 : pricedTokens / totalTokens,
  };
  return {
    buckets,
    sessionRows,
    claudeTurns: turns?.rows(),
    ...attribution.rows(),
    contentAttribution: content?.project(options.calibrateContentFigures),
    apiEquivalentCost,
  };
}

function pricingTokens(usage: ClaudeIndexedUsage) {
  const [freshInput, cacheRead, output, cacheWrite5m, cacheWrite1h] = usage.tokens;
  return { freshInput, cacheRead, output, cacheWrite5m, cacheWrite1h };
}

function addUsage(
  bucket: UtcBucketAggregate,
  usage: ClaudeIndexedUsage,
  rowPricingTokens: PricingTokens,
  price: { costUsd: number; pricedTokens: number },
): void {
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
  bucket.pricedTokens += price.pricedTokens;
  bucket.costUsd += price.costUsd;
  if (usage.model) addModelUsage(bucket, usage.model,
    { tokens, turns: 1, costUsd: price.costUsd, pricingTokens: rowPricingTokens });
}
