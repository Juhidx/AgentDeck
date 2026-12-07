import { randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { relayJobIdentifier } from '../../shared/events';
import type { RelayTerminalStatus } from '../../shared/relay';
import { recursiveCleanup, sweepStaleArtifacts } from '../artifact-cleanup';
import { errorCode, json, localDirectory, object, readBoundedFile, renameWithRetry, RuntimeError,
  writeAtomically } from '../files';
import { LockBusyError, withFileLock } from '../locks';
import { maxRelayStageManifestBytes, relayStageKind as manifestKind, relayStageParts as storage } from '../relay-metadata';
import { fileRecord, maxStageFiles, maxStagePathBytes, readScopedFile, sameFingerprint, scopedTarget, stageDigestPattern,
  type StagedFile } from './stage-files';
import { StageStopVerifier } from './stage-quiescence';
import { applyStageTransaction, readStageJournal, recoverStageTransaction, stageReviewRevision,
  type StageChange } from './stage-transaction';
import { canonicalDirectory, jobDirectory } from './workspace-paths';

interface StageManifest {
  files: StagedFile[];
  jobId: string | undefined;
}

interface LinkedStage {
  root: string;
  store: string;
  directory: string;
  id: string;
  files: StagedFile[];
  jobStatus: RelayTerminalStatus | 'runner_lost';
}

const manifestName = 'stage.json';
const workspaceName = 'files';
const reviewTextBytes = 512 * 1024;
const ignored = new Set(['.git', '.worker-state', '.attic', 'node_modules']);
const lockOptions = { waitMs: 2000, verifyOwnerIdentity: true };
const transientStage = /^\.(?:preparing-[\w-]{6}|abandoned-[a-f0-9]{16})$/;

/** Owns isolated workspaces and serializes changes to their file claims. */
export class StagedRelayWorkspaces {
  constructor(private readonly stop = new StageStopVerifier()) {}

  async prepare(workspace: string, allowedFiles: readonly string[]) {
    const paths = normalizeStageScope(allowedFiles);
    const root = await canonicalDirectory(workspace);
    const store = await jobDirectory(root, storage, true);
    return withFileLock(join(store, 'claims.lock'), async () => {
      await writeAtomically(join(store, '.gitignore'), '*\n', { createOnly: true }).catch(error => {
        if (errorCode(error) !== 'EEXIST') throw error;
      });
      await sweepStaleArtifacts(store, transientStage, 'directory');
      await assertUnclaimed(store, paths);
      const id = randomBytes(8).toString('hex');
      const temporary = await mkdtemp(join(store, '.preparing-'));
      const staged = join(temporary, workspaceName);
      try {
        await mkdir(staged, { mode: 0o700 });
        const files: StagedFile[] = [];
        for (const path of paths) {
          await scopedTarget(root, path).catch(error => {
            if (errorCode(error) !== 'ENOENT') throw error;
            throw new RuntimeError(`The parent directory for "${path}" must exist before staging.`);
          });
          const original = await readScopedFile(root, path);
          if (process.platform === 'win32' && original && !(original.mode & 0o200)) {
            throw new RuntimeError('A read-only Windows file cannot be staged for Relay writes.');
          }
          const target = join(staged, path);
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          if (original) {
            await writeAtomically(target, original.bytes, { createOnly: true, mode: original.mode, tempDir: temporary });
            if ((await lstat(target)).nlink !== 1) {
              throw new RuntimeError('Could not prepare an unshared Relay staged file.');
            }
          }
          files.push(fileRecord(path, original));
        }
        await writeAtomically(join(temporary, manifestName), json({ kind: manifestKind, version: 1, id, files }), { createOnly: true });
        await renameWithRetry(temporary, join(store, id));
        return { stage_id: id, status: 'staged', workspace: join(store, id, workspaceName), allowed_files: paths };
      } catch (error) {
        await removeStage(store, temporary).catch(() => undefined);
        throw error;
      }
    }, lockOptions);
  }

  async attach(workspace: string, stageId: string, jobId: string): Promise<void> {
    const id = requireStageId(stageId);
    if (!relayJobIdentifier(jobId)) throw new RuntimeError('Invalid Relay job ID for staged workspace.');
    const root = await canonicalDirectory(workspace);
    const store = await jobDirectory(root, storage, false);
    let committed = false;
    await withFileLock(join(store, 'claims.lock'), async () => {
      const directory = await jobDirectory(store, [id], false);
      const manifest = await readManifest(directory, id);
      if (manifest.jobId !== undefined) throw new RuntimeError('The Relay stage is already attached to a job.');
      await checkedStageDirectory(directory, manifest.files);
      for (const baseline of manifest.files) {
        if (!await matchesOriginal(root, baseline)) throw new RuntimeError('The Relay stage originals changed before launch.');
      }
      await writeAtomically(join(directory, manifestName),
        json({ kind: manifestKind, version: 1, id, files: manifest.files, job_id: jobId }));
      committed = true;
    }, lockOptions).catch(error => {
      // The persisted binding survives a lock cleanup failure. Publish the runner
      // for that binding so its job record and claim do not become disconnected.
      if (!committed) throw error;
    });
  }

  async workerDirectory(workspace: string, stageId: string, jobId: string): Promise<string> {
    return (await this.workerScope(workspace, stageId, jobId)).directory;
  }

  async workerScope(workspace: string, stageId: string, jobId: string) {
    const id = requireStageId(stageId);
    const root = await canonicalDirectory(workspace);
    const directory = await jobDirectory(root, [...storage, id], false);
    const manifest = await readManifest(directory, id);
    if (manifest.jobId !== jobId) throw new RuntimeError('This Relay job does not own the stage.');
    return { directory: await checkedStageDirectory(directory, manifest.files), paths: manifest.files.map(file => file.path) };
  }

  async list(workspace: string) {
    const root = await canonicalDirectory(workspace);
    const store = await jobDirectory(root, storage, false).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    if (!store) return { stages: [] };
    const candidates = [];
    for (const entry of await localDirectory(store)) {
      if (!entry.isDirectory() || !relayJobIdentifier(entry.name)) continue;
      const info = await lstat(join(store, entry.name)).catch(() => undefined);
      if (info?.isDirectory()) candidates.push({ id: entry.name, updatedAt: info.mtimeMs });
    }
    candidates.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const stages = [];
    for (const { id } of candidates.slice(0, 100)) {
      try {
        const directory = await jobDirectory(store, [id], false);
        const { jobId, files } = await readManifest(directory, id);
        const journal = await readStageJournal(directory, files);
        const status = journal?.state === 'applied' ? 'applied' : journal?.state === 'applying' ? 'interrupted' :
          jobId ? 'attached' : 'staged';
        stages.push({ stage_id: id, status, ...(jobId && { job_id: jobId }) });
      } catch {
        stages.push({ stage_id: id, status: 'unavailable' });
      }
    }
    return { stages, ...(candidates.length > stages.length && { truncated: true }) };
  }

  async inspect(workspace: string, stageId: string, expectedJobId?: string) {
    const id = requireStageId(stageId);
    const root = await canonicalDirectory(workspace);
    const store = await jobDirectory(root, storage, false);
    return withFileLock(join(store, 'claims.lock'), async () => {
      const directory = await jobDirectory(store, [id], false);
      const { files, jobId } = await readManifest(directory, id);
      if (expectedJobId !== undefined && jobId !== expectedJobId) return { stage_id: id, status: 'unavailable' } as const;
      const journal = await readStageJournal(directory, files);
      if (journal?.state === 'applied' || journal?.state === 'applying') {
        return { stage_id: id, job_id: jobId, status: journal.state === 'applied' ? 'applied' : 'interrupted' } as const;
      }
      if (!jobId) return inspectFiles(root, directory, id, files);
      const reviewed = await this.stop.whileStopped(root, id, jobId,
        jobStatus => inspectFiles(root, directory, id, files, jobId, jobStatus !== 'runner_lost'));
      if (reviewed.outcome === 'verified') return reviewed.value;
      return { stage_id: id, status: 'attached', job_id: jobId, reason: reviewed.reason } as const;
    }, lockOptions).catch(error => stageLockFailure(id, error));
  }

  async reviewFile(workspace: string, stageId: string, expectedJobId: string, path: string) {
    return this.withLinkedStage(workspace, stageId, lockOptions, async ({ root, directory, files }) => {
      const journal = await readStageJournal(directory, files);
      if (journal && journal.state !== 'rolled_back') return { status: 'unavailable' } as const;
      const baseline = files.find(file => file.path === path);
      if (!baseline) return { status: 'unavailable' } as const;
      const staged = await checkedStageDirectory(directory, files);
      const original = await readScopedFile(root, path);
      const changed = await readScopedFile(staged, path, { requireSingleLink: true });
      if (sameFingerprint(baseline, fileRecord(path, changed))) return { status: 'unchanged' } as const;
      const before = reviewText(original?.bytes);
      const after = reviewText(changed?.bytes);
      if (before === undefined || after === undefined) return { status: 'unsupported_content' } as const;
      return { status: 'available', before, after, beforeMode: original?.mode ?? null, afterMode: changed?.mode ?? null,
        originalDrifted: !sameFingerprint(baseline, fileRecord(path, original)) } as const;
    }, expectedJobId);
  }

  async planAbandon(workspace: string, stageId: string, expectedJobId: string) {
    return this.withLinkedStage(workspace, stageId, lockOptions, async ({ directory, files }) => {
      const reason = await stageAbandonBlock(directory, files, true);
      return reason ? { status: 'blocked', reason } as const : { status: 'ready' } as const;
    }, expectedJobId, 'abandon');
  }

  async abandon(workspace: string, stageId: string, expectedJobId?: string) {
    const id = requireStageId(stageId);
    const root = await canonicalDirectory(workspace);
    const store = await jobDirectory(root, storage, false);
    return withFileLock(join(store, 'claims.lock'), async () => {
      const directory = await jobDirectory(store, [id], false);
      const { files, jobId } = await readManifest(directory, id);
      if (expectedJobId !== undefined && jobId !== expectedJobId) return { stage_id: id, status: 'blocked', reason: 'job_unavailable' } as const;
      const reason = await stageAbandonBlock(directory, files, expectedJobId !== undefined);
      if (reason) return { stage_id: id, status: 'blocked', reason } as const;
      if (!jobId) return abandonStage(store, directory, id);
      const abandoned = await this.stop.whileStopped(root, id, jobId, () => abandonStage(store, directory, id), 'abandon');
      if (abandoned.outcome === 'verified') return abandoned.value;
      return { stage_id: id, status: 'blocked', job_id: jobId, reason: abandoned.reason } as const;
    }, lockOptions).catch(error => stageLockFailure(id, error));
  }

  async apply(workspace: string, stageId: string, deleteFiles: readonly string[] = [],
    approval?: { jobId?: string; reviewRevision: string }) {
    const deletes = deleteFiles.length ? normalizeStageScope(deleteFiles) : [];
    return this.withLinkedStage(workspace, stageId, { ...lockOptions, waitMs: 0 }, async ({ root, store, directory, id, files, jobStatus }) => {
      if (jobStatus === 'runner_lost') return { status: 'blocked', reason: 'runner_lost' };
      if (deletes.some(path => !files.some(file => file.path === path))) {
        return { status: 'blocked', reason: 'deletion_outside_scope' };
      }
      await assertUnclaimed(store, [], id);
      const staged = await stageDirectoryInScope(directory, files);
      if (!staged) return { status: 'scope_rejected' };
      return applyStageTransaction(root, directory, staged, files, deletes, approval?.reviewRevision);
    }, approval?.jobId);
  }

  async recover(workspace: string, stageId: string) {
    return this.withLinkedStage(workspace, stageId, lockOptions, ({ root, directory, files }) =>
      recoverStageTransaction(root, directory, files));
  }

  private async withLinkedStage<T extends { status: string }>(workspace: string, stageId: string, options: typeof lockOptions,
    operation: (stage: LinkedStage) => Promise<T>, expectedJobId?: string, purpose?: 'abandon') {
    const id = requireStageId(stageId);
    const root = await canonicalDirectory(workspace);
    const store = await jobDirectory(root, storage, false);
    return withFileLock(join(store, 'claims.lock'), async () => {
      const directory = await jobDirectory(store, [id], false);
      const { files, jobId } = await readManifest(directory, id);
      if (!jobId) return { stage_id: id, status: 'blocked', reason: 'unattached_stage' } as const;
      if (expectedJobId !== undefined && jobId !== expectedJobId) {
        return { stage_id: id, status: 'blocked', reason: 'job_unavailable' } as const;
      }
      const result = await this.stop.whileStopped(root, id, jobId,
        jobStatus => operation({ root, store, directory, id, files, jobStatus }), purpose);
      if (result.outcome === 'blocked') return { stage_id: id, job_id: jobId, status: 'blocked', reason: result.reason } as const;
      return { stage_id: id, job_id: jobId, ...result.value };
    }, options).catch(error => stageLockFailure(id, error));
  }
}

function stageLockFailure(id: string, error: unknown) {
  if (error instanceof LockBusyError) return { stage_id: id, status: 'blocked', reason: 'stage_lock_held' } as const;
  throw error;
}

async function stageAbandonBlock(directory: string, files: StagedFile[], preserveApplied: boolean) {
  const { state } = await readStageJournal(directory, files) ?? {};
  if (state === 'applying') return 'recovery_required';
  if (state === 'applied' && preserveApplied) return 'already_applied';
}

function reviewText(bytes: Buffer | undefined): string | undefined {
  if (!bytes) return '';
  if (bytes.length > reviewTextBytes || bytes.includes(0)) return;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    // VS Code's text diff cannot represent these bytes faithfully.
  }
}

async function inspectFiles(root: string, directory: string, id: string, files: StagedFile[],
  jobId?: string, includeReviewRevision = false) {
  const identity = { stage_id: id, ...(jobId && { job_id: jobId, stop_scope: 'job_object' }) };
  const staged = await stageDirectoryInScope(directory, files);
  if (!staged) return { ...identity, status: 'scope_rejected' } as const;
  const drifted: string[] = [];
  const updated: string[] = [];
  const missing: string[] = [];
  const changes: StageChange[] = [];
  for (const [index, baseline] of files.entries()) {
    const { path } = baseline;
    if (!await matchesOriginal(root, baseline)) drifted.push(path);
    const stagedFile = fileRecord(path, await readScopedFile(staged, path, { requireSingleLink: true }));
    if (!sameFingerprint(stagedFile, baseline)) {
      (stagedFile.hash === null ? missing : updated).push(path);
      if (includeReviewRevision) changes.push({ index, next: { hash: stagedFile.hash, mode: stagedFile.mode } });
    }
  }
  const status = drifted.length ? 'drift_blocked' : jobId ? 'verified_stopped' : 'staged';
  const reviewRevision = includeReviewRevision && status === 'verified_stopped' ? stageReviewRevision(files, changes) : undefined;
  return { ...identity, status, updated, missing, drifted, ...(reviewRevision && { review_revision: reviewRevision }) };
}

async function abandonStage(store: string, directory: string, id: string) {
  const abandoned = join(store, `.abandoned-${id}`);
  // Remove the claim atomically before recursing, so an interrupted cleanup
  // cannot leave a partial manifest blocking unrelated prepares.
  await renameWithRetry(directory, abandoned);
  const cleanupPending = await removeStage(store, abandoned).then(() => false, () => true);
  return { stage_id: id, status: 'abandoned', cleanup_pending: cleanupPending } as const;
}

async function checkedStageDirectory(directory: string, files: StagedFile[]) {
  const staged = await stageDirectoryInScope(directory, files);
  if (!staged) throw new RuntimeError('The Relay stage contains files outside its scope.');
  return staged;
}

async function stageDirectoryInScope(directory: string, files: StagedFile[]) {
  const staged = await jobDirectory(directory, [workspaceName], false);
  if (await withinScope(staged, '', files.map(file => file.path))) return staged;
}

function requireStageId(value: string) {
  const id = relayJobIdentifier(value);
  if (!id) throw new RuntimeError('A Relay stage ID must contain 16 lowercase hexadecimal characters.');
  return id;
}

export function normalizeStageScope(paths: readonly string[]): string[] {
  if (!paths.length || paths.length > maxStageFiles) throw new RuntimeError(`Provide between 1 and ${maxStageFiles} allowed file paths.`);
  const normalized: string[] = [];
  const directories = new Map<string, string>();
  for (const value of paths) {
    if (typeof value !== 'string' || Buffer.byteLength(value) > maxStagePathBytes) throw new RuntimeError('Invalid Relay stage file path.');
    const parts = value.split(/[\\/]/);
    if (parts.some(part => !part || part === '.' || /[ .]$/.test(part) || /[\p{Cc}<>:"|?*]/u.test(part) ||
        ignored.has(part.toLowerCase()) || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?: *\.|$)/i.test(part))) {
      throw new RuntimeError('Relay stage paths must name exact relative files outside reserved directories.');
    }
    const path = parts.join('/');
    if (normalized.some(other => pathsOverlap(path, other))) throw new RuntimeError('Relay stage file paths overlap.');
    for (let depth = 1; depth < parts.length; depth++) {
      const directory = parts.slice(0, depth).join('/');
      const key = pathKey(directory);
      const existing = directories.get(key);
      if (existing !== undefined && existing !== directory) throw new RuntimeError('Relay stage directory aliases overlap.');
      directories.set(key, directory);
    }
    normalized.push(path);
  }
  return normalized;
}

function pathsOverlap(left: string, right: string) {
  const a = pathKey(left);
  const b = pathKey(right);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function pathKey(path: string) {
  // The host and the project's filesystem can have different aliasing rules.
  return path.normalize('NFC').toLowerCase();
}

async function assertUnclaimed(store: string, paths: string[], skip?: string) {
  for (const entry of await localDirectory(store)) {
    const id = relayJobIdentifier(entry.name);
    if (!id || id === skip || !entry.isDirectory()) continue;
    const directory = await jobDirectory(store, [id], false);
    const { files } = await readManifest(directory, id);
    const journal = await readStageJournal(directory, files);
    if (journal?.state === 'applied') continue;
    if (journal?.state === 'applying') throw new RuntimeError(`Relay stage ${id} requires apply recovery.`);
    if (files.some(file => paths.some(path => pathsOverlap(path, file.path)))) {
      throw new RuntimeError(`An allowed file overlaps active Relay stage ${id}.`);
    }
  }
}

async function readManifest(directory: string, id: string): Promise<StageManifest> {
  const { bytes } = await readBoundedFile(join(directory, manifestName), { maxBytes: maxRelayStageManifestBytes, whole: true, stable: true });
  const invalid = () => new RuntimeError('Invalid Relay staging manifest.');
  let manifest: Record<string, unknown> | undefined;
  try {
    manifest = object(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw invalid();
  }
  if (manifest?.kind !== manifestKind || manifest.version !== 1 || manifest.id !== id || !Array.isArray(manifest.files) ||
      manifest.files.length > maxStageFiles) throw invalid();
  const jobId = relayJobIdentifier(manifest.job_id);
  if (manifest.job_id !== undefined && !jobId) throw invalid();
  const files = manifest.files.map((value: unknown) => {
    const file = object(value);
    if (typeof file?.path !== 'string') throw invalid();
    const { path, hash, mode } = file;
    if (hash === null && mode === null) return { path, hash, mode };
    if (typeof hash !== 'string' || !stageDigestPattern.test(hash) || typeof mode !== 'number' ||
        !Number.isInteger(mode) || mode < 0 || mode > 0o777) throw invalid();
    return { path, hash, mode };
  });
  const paths = normalizeStageScope(files.map(file => file.path));
  if (paths.some((path, index) => path !== files[index]?.path)) throw invalid();
  return { files, jobId };
}

async function matchesOriginal(root: string, baseline: StagedFile): Promise<boolean> {
  try {
    if (baseline.hash === null) await scopedTarget(root, baseline.path);
    return sameFingerprint(fileRecord(baseline.path, await readScopedFile(root, baseline.path)), baseline);
  } catch {
    return false;
  }
}

async function withinScope(root: string, prefix: string, paths: string[]): Promise<boolean> {
  const directory = prefix ? await jobDirectory(root, prefix.split('/'), false) : root;
  for (const entry of await localDirectory(directory)) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile() && paths.includes(path)) {
      const info = await lstat(join(directory, entry.name));
      if (!info.isFile() || info.nlink !== 1) return false;
      continue;
    }
    if (!entry.isDirectory() || !paths.some(file => file.startsWith(`${path}/`)) ||
        !await withinScope(root, path, paths)) return false;
  }
  return true;
}

async function removeStage(store: string, directory: string) {
  const name = relative(store, directory);
  if (!transientStage.test(name)) throw new RuntimeError('Invalid Relay staging cleanup path.');
  const checked = await jobDirectory(store, [name], false);
  await rm(checked, recursiveCleanup);
}
