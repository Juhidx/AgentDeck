import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  comparePortableEntries, comparePortableFallbacks, parsePortableBundle,
  type AnalyticsPortableBundleV1, type OverlapPolicy, type PortableBucketFallback, type PortableUsageEntry,
  type ReconciliationPreview,
} from '../../shared/analytics-portable';
import { compactJson, errorCode, json, localDirectory, readBoundedFile, RuntimeError, unlinkWithRetry, writeAtomically } from '../files';
import { withFileLock } from '../locks';
import { analyticsDirectory, analyticsDirectoryExists } from './index-store';
import { GitProjectResolver, type PortableProjectIdentity } from './project-identity';
import { AnalyticsReconciliationMatrix } from './reconciliation-matrix';

export const maxPortableBundleBytes = 16 * 1024 * 1024; // 16 MiB
const maxLedgersBytes = 64 * 1024;
const maxQuarantineFiles = 3;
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
      const { bytes } = await readBoundedFile(this.importedFile, { maxBytes: maxPortableBundleBytes });
      const parsed = parsePortableBundle(JSON.parse(bytes.toString('utf8')) as unknown);
      if (parsed) {
        return { entries: parsed.entries, bucketFallbacks: parsed.bucketFallbacks ?? [] };
      }
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return { entries: [], bucketFallbacks: [] };
    }
    await this.quarantineImported();
    return { entries: [], bucketFallbacks: [] };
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
      entries: [...entries].sort(comparePortableEntries),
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
    const filtered = entries.filter(e => e.projectKey === project.projectKey).sort(comparePortableEntries);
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
    const existingEntries = [...liveEntries, ...imported.entries];
    return this.matrix.preview({
      bundle,
      existingEntries,
      existingFallbacks: imported.bucketFallbacks,
      myAccountKeys,
    });
  }

  async commitImport(importSealId: string, overlapPolicy: OverlapPolicy = 'keep-higher'): Promise<ReconciliationPreview> {
    const result = this.matrix.applySealed(importSealId, overlapPolicy);
    const origin = await this.originId();
    await mkdir(this.importedDir, { recursive: true, mode: 0o700 });
    await withFileLock(this.lockFile, async () => {
      const bundle: AnalyticsPortableBundleV1 = {
        schemaVersion: 1,
        scope: 'overall',
        exportedAt: new Date(this.clock()).toISOString(),
        originId: origin,
        entries: result.mergedEntries,
        ...(result.mergedFallbacks.length ? { bucketFallbacks: result.mergedFallbacks } : {}),
      };
      await writeVerifiedJson(this.importedFile, bundle, { compact: true });
    }, { waitMs: 2000 });
    return result.preview;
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

    const ledgerPath = join(resolve(repoRoot), '.agentdeck', 'usage.json');
    const existing = await this.readProjectLedger(repoRoot);
    const existingEntries = existing?.entries ?? [];

    // Separate foreign partitions (preserved verbatim!) from local user's partition.
    const foreignEntries = existingEntries.filter(entry => !myAccountKeys.has(entry.ownerAccountKey));
    const existingOwnedEntries = existingEntries.filter(entry => myAccountKeys.has(entry.ownerAccountKey));

    const incomingOwned = myEntries.filter(entry =>
      entry.projectKey === project.projectKey && myAccountKeys.has(entry.ownerAccountKey));
    const origin = await this.originId();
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

  private async quarantineImported(): Promise<void> {
    try {
      await rename(this.importedFile, `${this.importedFile}.corrupt-${this.clock()}`);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return;
    }
    const entries = await localDirectory(this.importedDir).catch(() => []);
    const stale = entries
      .filter(entry => entry.isFile() && /^imported-bundles\.json\.corrupt-\d{1,15}$/.test(entry.name))
      .map(entry => entry.name)
      .sort()
      .slice(0, -maxQuarantineFiles);
    await Promise.all(stale.map(name => unlinkWithRetry(join(this.importedDir, name)).catch(() => undefined)));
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
