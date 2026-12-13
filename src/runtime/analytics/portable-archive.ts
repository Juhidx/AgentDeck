import { randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  comparePortableEntries, comparePortableFallbacks, parsePortableBundle,
  type AnalyticsPortableBundleV1, type OverlapPolicy, type PortableBucketFallback, type PortableUsageEntry,
  type ReconciliationPreview,
} from '../../shared/analytics-portable';
import {
  compactJson, errorCode, isTransientFileError, json, quarantineCorruptFile, readBoundedFile, RuntimeError,
  unlinkWithRetry, writeAtomically,
} from '../files';
import { withFileLock } from '../locks';
import { analyticsDirectory, analyticsDirectoryExists } from './index-store';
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
  private readonly ledgersFile: string;
  private readonly lockFile: string;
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
    this.ledgersFile = join(directory, 'ledgers.json');
    this.lockFile = join(directory, '.state.lock');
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

  async loadImported(): Promise<ImportedStoreState> {
    if (!await analyticsDirectoryExists(this.importedDir)) return { entries: [], bucketFallbacks: [] };
    try {
      const result = await this.parseImportedFile();
      if (result.status === 'missing') return { entries: [], bucketFallbacks: [] };
      if (result.status === 'ok') return result.state;
    } catch (error) {
      if (!isTransientFileError(error)) throw error;
    }
    return withFileLock(this.lockFile, () => this.readImportedLocked(), { waitMs: 2000 });
  }

  async readBundleFile(filePath: string): Promise<AnalyticsPortableBundleV1> {
    const { bytes } = await readBoundedFile(resolve(filePath), { maxBytes: maxPortableBundleBytes });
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

  async commitImport(importSealId: string, overlapPolicy: OverlapPolicy = 'keep-higher'): Promise<ReconciliationPreview> {
    if (!this.matrix.hasValidSeal(importSealId)) {
      throw new Error('Import preview seal is unknown or expired. Preview the bundle before importing.');
    }
    const origin = await this.originId();
    await mkdir(this.importedDir, { recursive: true, mode: 0o700 });
    return withFileLock(this.lockFile, async () => {
      const current = await this.readImportedLocked();
      const result = this.matrix.applySealed(importSealId, overlapPolicy, {
        entries: current.entries,
        fallbacks: current.bucketFallbacks,
      });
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

  async clearImported(): Promise<boolean> {
    if (!await analyticsDirectoryExists(this.importedDir)) return false;
    return withFileLock(this.lockFile, async () => {
      try {
        await unlinkWithRetry(this.importedFile);
        return true;
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return false;
        throw error;
      }
    }, { waitMs: 2000 });
  }

  async isLedgerEnabled(repoRoot: string): Promise<boolean> {
    const project = await this.gitProjects.resolve(repoRoot);
    const enabled = await this.loadEnabledLedgers();
    return enabled.has(project.projectKey);
  }

  async setLedgerEnabled(repoRoot: string, enable: boolean): Promise<PortableProjectIdentity> {
    const project = await this.gitProjects.resolve(repoRoot);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await withFileLock(this.lockFile, async () => {
      const enabled = await this.loadEnabledLedgers();
      if (enable) enabled.add(project.projectKey);
      else enabled.delete(project.projectKey);
      await writeAtomically(this.ledgersFile, json({ schemaVersion: 1, enabledProjectKeys: [...enabled].sort() }));
    }, { waitMs: 2000 });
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
    options: { forceEnabled?: boolean; project?: PortableProjectIdentity } = {},
  ): Promise<LedgerSyncResult> {
    const project = options.project ?? await this.gitProjects.resolve(repoRoot);
    const enabled = options.forceEnabled ?? (await this.loadEnabledLedgers()).has(project.projectKey);
    if (!enabled) {
      return { status: 'disabled', project };
    }

    const origin = await this.originId();
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    return withFileLock(this.lockFile, async () => {
      const ledgerPath = join(resolve(repoRoot), '.agentdeck', 'usage.json');
      const existing = await this.readProjectLedger(repoRoot);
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
      const finalBundle: AnalyticsPortableBundleV1 = {
        schemaVersion: 1,
        scope: 'project',
        exportedAt: new Date(this.clock()).toISOString(),
        originId: origin,
        project,
        entries: finalEntries,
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

  private async loadEnabledLedgers(): Promise<Set<string>> {
    if (!await analyticsDirectoryExists(this.directory)) return new Set();
    try {
      const { bytes } = await readBoundedFile(this.ledgersFile, { maxBytes: maxLedgersBytes });
      const parsed = JSON.parse(bytes.toString('utf8')) as { schemaVersion?: unknown; enabledProjectKeys?: unknown };
      if (parsed?.schemaVersion === 1 && Array.isArray(parsed.enabledProjectKeys)) {
        return new Set(parsed.enabledProjectKeys.filter((k): k is string => typeof k === 'string'));
      }
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return new Set();
    }
    return new Set();
  }

  private async parseImportedFile(): Promise<
    | { status: 'missing' }
    | { status: 'ok'; state: ImportedStoreState }
    | { status: 'corrupt'; bytes: Buffer }
  > {
    let bytes: Buffer;
    try {
      bytes = (await readBoundedFile(this.importedFile, { maxBytes: maxPortableBundleBytes, whole: true })).bytes;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return { status: 'missing' };
      throw error;
    }
    try {
      const parsed = parsePortableBundle(JSON.parse(bytes.toString('utf8')) as unknown);
      if (parsed) return { status: 'ok', state: { entries: parsed.entries, bucketFallbacks: parsed.bucketFallbacks ?? [] } };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    return { status: 'corrupt', bytes };
  }

  private async readImportedLocked(): Promise<ImportedStoreState> {
    const result = await this.parseImportedFile();
    if (result.status === 'missing') return { entries: [], bucketFallbacks: [] };
    if (result.status === 'ok') return result.state;
    await quarantineCorruptFile(this.importedFile, result.bytes, { clock: this.clock });
    return { entries: [], bucketFallbacks: [] };
  }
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
