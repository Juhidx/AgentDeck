import { randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  comparePortableEntries, comparePortableFallbacks, parsePortableBundle,
  type AnalyticsPortableBundleV1, type OverlapPolicy, type PortableBucketFallback, type PortableUsageEntry,
  type ReconciliationPreview,
} from '../../shared/analytics-portable';
import {
  compactJson, errorCode, json, readBoundedFile, RuntimeError, writeAtomically,
} from '../files';
import { withFileLock } from '../locks';
import { analyticsDirectory } from './index-store';
import { LockedJsonStore } from './locked-json-store';
import { GitProjectResolver, type PortableProjectIdentity } from './project-identity';
import { AnalyticsReconciliationMatrix, dedupePortableEntries } from './reconciliation-matrix';

export const maxPortableBundleBytes = 16 * 1024 * 1024; // 16 MiB
const maxLedgersBytes = 64 * 1024;
const originIdPattern = /^[a-f0-9]{16}$/;

export interface ImportedStoreState {
  entries: PortableUsageEntry[];
  bucketFallbacks: PortableBucketFallback[];
}

export interface LedgerSyncResult {
  status: 'disabled' | 'synced';
  ledgerPath?: string;
  project?: PortableProjectIdentity;
  writtenBytes?: number;
  ownedEntries?: number;
  preservedForeignEntries?: number;
}

export class AnalyticsArchiveStore {
  private readonly originFile: string;
  private readonly importedDir: string;
  private readonly importedFile: string;
  private readonly lockFile: string;
  private readonly importedStore: LockedJsonStore<ImportedStoreState>;
  private readonly ledgersStore: LockedJsonStore<Set<string>>;
  private readonly matrix: AnalyticsReconciliationMatrix;
  private readonly gitProjects: GitProjectResolver;
  private cachedOriginId: Promise<string> | undefined;

  constructor(
    private readonly directory = analyticsDirectory(),
    private readonly clock: () => number = Date.now,
    matrix?: AnalyticsReconciliationMatrix,
    gitProjects?: GitProjectResolver,
  ) {
    this.originFile = join(directory, 'origin.id');
    this.importedDir = join(directory, 'imported');
    this.importedFile = join(this.importedDir, 'imported-bundles.json');
    this.lockFile = join(directory, '.state.lock');
    this.importedStore = new LockedJsonStore({
      filePath: this.importedFile,
      lockPath: this.lockFile,
      maxBytes: maxPortableBundleBytes,
      parse: raw => {
        const parsed = parsePortableBundle(raw);
        return parsed ? { entries: parsed.entries, bucketFallbacks: parsed.bucketFallbacks ?? [] } : undefined;
      },
      empty: () => ({ entries: [], bucketFallbacks: [] }),
      clock,
    });
    this.ledgersStore = new LockedJsonStore({
      filePath: join(directory, 'ledgers.json'),
      lockPath: this.lockFile,
      maxBytes: maxLedgersBytes,
      parse: parseLedgersDocument,
      empty: () => new Set<string>(),
      clock,
    });
    this.matrix = matrix ?? new AnalyticsReconciliationMatrix(clock);
    this.gitProjects = gitProjects ?? new GitProjectResolver();
  }

  clearPendingSeals(): void {
    this.matrix.clearSeals();
  }

  originId(): Promise<string> {
    this.cachedOriginId ??= this.loadOriginId().catch(error => {
      this.cachedOriginId = undefined;
      throw error;
    });
    return this.cachedOriginId;
  }

  private async loadOriginId(): Promise<string> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    return withFileLock(this.lockFile, async () => {
      try {
        const { bytes } = await readBoundedFile(this.originFile, { maxBytes: 64 });
        const existing = bytes.toString('utf8').trim();
        if (originIdPattern.test(existing)) return existing;
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
      const created = randomBytes(8).toString('hex');
      await writeAtomically(this.originFile, `${created}\n`, { mode: 0o600 });
      return created;
    }, { waitMs: 2000 });
  }

  loadImported(): Promise<ImportedStoreState> {
    return this.importedStore.read();
  }

  async readBundleFile(filePath: string): Promise<AnalyticsPortableBundleV1> {
    const { bytes } = await readBoundedFile(resolve(filePath), { maxBytes: maxPortableBundleBytes, whole: true });
    let raw: unknown;
    try {
      raw = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw new RuntimeError('Portable analytics bundle is not valid JSON.');
    }
    const bundle = parsePortableBundle(raw);
    if (!bundle) {
      throw new RuntimeError('Portable analytics bundle failed schema or security validation.');
    }
    return bundle;
  }

  async exportOverall(
    entries: readonly PortableUsageEntry[],
    outPath: string,
    bucketFallbacks?: readonly PortableBucketFallback[],
    options: { createOnly?: boolean } = {},
  ): Promise<{ bytesWritten: number; bundle: AnalyticsPortableBundleV1 }> {
    const origin = await this.originId();
    const bundle: AnalyticsPortableBundleV1 = {
      schemaVersion: 1,
      scope: 'overall',
      exportedAt: new Date(this.clock()).toISOString(),
      originId: origin,
      entries: dedupePortableEntries(entries),
      ...(bucketFallbacks?.length ? { bucketFallbacks: [...bucketFallbacks].sort(comparePortableFallbacks) } : {}),
    };
    const bytesWritten = await writeVerifiedJson(resolve(outPath), bundle, options);
    return { bytesWritten, bundle };
  }

  async exportProject(
    project: PortableProjectIdentity,
    entries: readonly PortableUsageEntry[],
    outPath: string,
    bucketFallbacks?: readonly PortableBucketFallback[],
    options: { createOnly?: boolean } = {},
  ): Promise<{ bytesWritten: number; bundle: AnalyticsPortableBundleV1 }> {
    const origin = await this.originId();
    const filtered = dedupePortableEntries(entries.filter(e => e.projectKey === project.projectKey));
    const filteredFallbacks = bucketFallbacks?.filter(e => e.projectKey === project.projectKey).sort(comparePortableFallbacks);
    const bundle: AnalyticsPortableBundleV1 = {
      schemaVersion: 1,
      scope: 'project',
      exportedAt: new Date(this.clock()).toISOString(),
      originId: origin,
      project,
      entries: filtered,
      ...(filteredFallbacks?.length ? { bucketFallbacks: filteredFallbacks } : {}),
    };
    const bytesWritten = await writeVerifiedJson(resolve(outPath), bundle, options);
    return { bytesWritten, bundle };
  }

  async previewImport(
    bundle: AnalyticsPortableBundleV1,
    myAccountKeys: ReadonlySet<string>,
    liveEntries: readonly PortableUsageEntry[] = [],
  ): Promise<ReconciliationPreview> {
    const imported = await this.loadImported();
    return this.matrix.preview({
      bundle,
      existingEntries: imported.entries,
      liveEntries,
      existingFallbacks: imported.bucketFallbacks,
      myAccountKeys,
    });
  }

  async commitImport(importSealId: string, overlapPolicy: OverlapPolicy = 'keep-higher',
    readOwners?: () => Promise<ReadonlySet<string>>): Promise<ReconciliationPreview> {
    if (!this.matrix.hasValidSeal(importSealId)) {
      throw new Error('Import preview seal is unknown or expired. Preview the bundle before importing.');
    }
    const origin = await this.originId();
    await mkdir(this.importedDir, { recursive: true, mode: 0o700 });
    return withFileLock(this.lockFile, async () => {
      const current = await this.importedStore.readLocked();
      const result = this.matrix.applySealed(importSealId, overlapPolicy, {
        entries: current.entries,
        fallbacks: current.bucketFallbacks,
      }, await readOwners?.());
      const bundle: AnalyticsPortableBundleV1 = {
        schemaVersion: 1,
        scope: 'overall',
        exportedAt: new Date(this.clock()).toISOString(),
        originId: origin,
        entries: result.mergedEntries,
        ...(result.mergedFallbacks.length ? { bucketFallbacks: result.mergedFallbacks } : {}),
      };
      await writeVerifiedJson(this.importedFile, bundle, { compact: true });
      return result.preview;
    }, { waitMs: 2000 });
  }

  clearImported(): Promise<boolean> {
    return this.importedStore.clear();
  }

  enabledLedgerKeys(): Promise<ReadonlySet<string>> {
    return this.ledgersStore.read();
  }

  async isProjectKeyLedgerEnabled(projectKey: string): Promise<boolean> {
    const enabled = await this.ledgersStore.read();
    return enabled.has(projectKey);
  }

  async isLedgerEnabled(repoRoot: string): Promise<boolean> {
    const project = await this.gitProjects.resolve(repoRoot);
    return this.isProjectKeyLedgerEnabled(project.projectKey);
  }

  async setLedgerEnabled(repoRoot: string, enable: boolean): Promise<PortableProjectIdentity> {
    const project = await this.gitProjects.resolve(repoRoot);
    await this.ledgersStore.update(enabled => {
      if (enable) enabled.add(project.projectKey);
      else enabled.delete(project.projectKey);
      return { content: json({ schemaVersion: 1, enabledProjectKeys: [...enabled].sort() }), result: undefined };
    });
    return project;
  }

  async readProjectLedger(repoRoot: string): Promise<AnalyticsPortableBundleV1 | undefined> {
    const ledgerPath = join(resolve(repoRoot), '.agentdeck', 'usage.json');
    try {
      return await this.readBundleFile(ledgerPath);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
  }

  /**
   * Partition-preserving per-project ledger sync:
   * - Never writes anything unless the repository is explicitly opted in.
   * - Preserves all foreign ownerAccountKey entries verbatim.
   * - Updates only the current user's myAccountKeys partition via Matrix Compare.
   * - Sorts deterministically by (ownerAccountKey, provider, utcBucket, model, entryDigest).
   */
  async syncProjectLedger(
    repoRoot: string,
    myEntries: readonly PortableUsageEntry[],
    myAccountKeys: ReadonlySet<string>,
    options: { project?: PortableProjectIdentity } = {},
  ): Promise<LedgerSyncResult> {
    const project = options.project ?? await this.gitProjects.resolve(repoRoot);
    const enabled = (await this.ledgersStore.read()).has(project.projectKey);
    if (!enabled) {
      return { status: 'disabled', project };
    }

    const origin = await this.originId();
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    return withFileLock(this.lockFile, async () => {
      // Disable uses this same lock. Consent may have changed while sync was waiting for it.
      if (!(await this.ledgersStore.readLocked()).has(project.projectKey)) return { status: 'disabled', project };
      const ledgerPath = join(resolve(repoRoot), '.agentdeck', 'usage.json');
      const existing = await this.readProjectLedger(repoRoot);
      if (existing && (existing.scope !== 'project' || existing.project?.projectKey !== project.projectKey ||
          existing.entries.some(entry => entry.projectKey !== project.projectKey) ||
          existing.bucketFallbacks?.some(entry => entry.projectKey !== project.projectKey))) {
        throw new RuntimeError('The existing ledger belongs to a different project. Sync cancelled.');
      }
      const existingEntries = existing?.entries ?? [];

      // Separate foreign partitions (preserved verbatim!) from local user's partition.
      const foreignEntries = existingEntries.filter(entry => !myAccountKeys.has(entry.ownerAccountKey));
      const existingOwnedEntries = existingEntries.filter(entry => myAccountKeys.has(entry.ownerAccountKey));

      const incomingOwned = myEntries.filter(entry =>
        entry.projectKey === project.projectKey && myAccountKeys.has(entry.ownerAccountKey));
      const incomingBundle: AnalyticsPortableBundleV1 = {
        schemaVersion: 1,
        scope: 'project',
        exportedAt: new Date(this.clock()).toISOString(),
        originId: origin,
        project,
        entries: incomingOwned,
      };

      const reconciled = this.matrix.reconcile({
        bundle: incomingBundle,
        existingEntries: existingOwnedEntries,
        myAccountKeys,
        allowUnattributed: false,
      }, 'keep-higher');

      const finalEntries = [...foreignEntries, ...reconciled.mergedEntries].sort(comparePortableEntries);
      if (existing &&
          existing.scope === 'project' &&
          existing.project?.projectKey === project.projectKey &&
          existing.project.label === project.label &&
          portableEntriesEqual(existingEntries, finalEntries)) {
        return {
          status: 'synced',
          ledgerPath,
          project,
          writtenBytes: 0,
          ownedEntries: reconciled.mergedEntries.length,
          preservedForeignEntries: foreignEntries.length,
        };
      }
      const finalBundle: AnalyticsPortableBundleV1 = {
        schemaVersion: 1,
        scope: 'project',
        exportedAt: new Date(this.clock()).toISOString(),
        originId: origin,
        project,
        entries: finalEntries,
        ...(existing?.bucketFallbacks?.length && { bucketFallbacks: existing.bucketFallbacks }),
      };

      await mkdir(dirname(ledgerPath), { recursive: true });
      const writtenBytes = await writeVerifiedJson(ledgerPath, finalBundle);
      return {
        status: 'synced',
        ledgerPath,
        project,
        writtenBytes,
        ownedEntries: reconciled.mergedEntries.length,
        preservedForeignEntries: foreignEntries.length,
      };
    }, { waitMs: 2000 });
  }
}

function parseLedgersDocument(raw: unknown): Set<string> | undefined {
  const parsed = raw as { schemaVersion?: unknown; enabledProjectKeys?: unknown } | null;
  if (parsed && typeof parsed === 'object' && parsed.schemaVersion === 1 && Array.isArray(parsed.enabledProjectKeys)) {
    return new Set(parsed.enabledProjectKeys.filter((key): key is string => typeof key === 'string'));
  }
  return undefined;
}

function portableEntriesEqual(left: readonly PortableUsageEntry[], right: readonly PortableUsageEntry[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.entryDigest !== b.entryDigest ||
        a.ownerAccountKey !== b.ownerAccountKey ||
        a.originId !== b.originId ||
        a.provider !== b.provider ||
        a.utcBucket !== b.utcBucket ||
        a.model !== b.model ||
        a.projectKey !== b.projectKey ||
        a.projectLabel !== b.projectLabel ||
        a.turns !== b.turns ||
        a.sessions !== b.sessions ||
        a.inputTokens !== b.inputTokens ||
        a.outputTokens !== b.outputTokens ||
        a.cacheReadTokens !== b.cacheReadTokens ||
        (a.cacheWrite5mTokens ?? 0) !== (b.cacheWrite5mTokens ?? 0) ||
        (a.cacheWrite1hTokens ?? 0) !== (b.cacheWrite1hTokens ?? 0) ||
        (a.reasoningTokens ?? 0) !== (b.reasoningTokens ?? 0) ||
        a.pricedTokens !== b.pricedTokens ||
        a.totalTokens !== b.totalTokens ||
        a.costUsd !== b.costUsd) {
      return false;
    }
  }
  return true;
}

async function writeVerifiedJson(
  targetPath: string,
  value: unknown,
  options: { createOnly?: boolean; compact?: boolean } = {},
): Promise<number> {
  const bytes = Buffer.from(options.compact ? compactJson(value) : json(value), 'utf8');
  await writeAtomically(targetPath, bytes, { ...(options.createOnly && { createOnly: true }) });
  const readBack = await readFile(targetPath);
  if (!readBack.equals(bytes)) {
    throw new RuntimeError('Portable archive verification failed: written bytes did not match.');
  }
  return bytes.byteLength;
}
