import { randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { relayJobIdentifier } from '../../shared/events';
import { recursiveCleanup, sweepStaleArtifacts } from '../artifact-cleanup';
import { errorCode, hash, json, localDirectory, object, readBoundedFile, renameWithRetry, RuntimeError,
  writeAtomically } from '../files';
import { withFileLock } from '../locks';
import { StageStopVerifier } from './stage-quiescence';
import { canonicalDirectory, jobDirectory } from './workspace-paths';

interface StagedFile {
  path: string;
  hash: string | null;
  mode: number | null;
}

interface StageManifest {
  files: StagedFile[];
  jobId: string | undefined;
}

const storage = ['.worker-state', 'agentdeck-workspaces'];
const manifestName = 'stage.json';
const workspaceName = 'files';
const manifestKind = 'agentdeck-relay-stage';
const maxAllowedFiles = 128;
const maxFileBytes = 16 * 1024 * 1024;
const manifestBytes = 256 * 1024;
const digest = /^[a-f0-9]{64}$/;
const ignored = new Set(['.git', '.worker-state', '.attic', 'node_modules']);
const lockOptions = { waitMs: 2000, verifyOwnerIdentity: true };
const transientStage = /^\.(?:preparing-[\w-]{6}|abandoned-[a-f0-9]{16})$/;

/** Owns isolated workspaces and serializes changes to their file claims. */
export class StagedRelayWorkspaces {
  constructor(private readonly stop = new StageStopVerifier()) {}

  async prepare(workspace: string, allowedFiles: readonly string[]) {
    const paths = normalizeScope(allowedFiles);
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
          const original = await readScopedFile(root, path);
          const target = join(staged, path);
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          if (original) await writeAtomically(target, original.bytes, { createOnly: true, mode: original.mode });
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
    const id = requireStageId(stageId);
    const root = await canonicalDirectory(workspace);
    const directory = await jobDirectory(root, [...storage, id], false);
    const manifest = await readManifest(directory, id);
    if (manifest.jobId !== jobId) throw new RuntimeError('This Relay job does not own the stage.');
    return checkedStageDirectory(directory, manifest.files);
  }

  async inspect(workspace: string, stageId: string) {
    const id = requireStageId(stageId);
    const root = await canonicalDirectory(workspace);
    const store = await jobDirectory(root, storage, false);
    return withFileLock(join(store, 'claims.lock'), async () => {
      const directory = await jobDirectory(store, [id], false);
      const { files, jobId } = await readManifest(directory, id);
      if (!jobId) return inspectFiles(root, directory, id, files);
      const reviewed = await this.stop.whileStopped(root, id, jobId, () => inspectFiles(root, directory, id, files, jobId));
      if (reviewed.outcome === 'verified') return reviewed.value;
      return { stage_id: id, status: 'attached', job_id: jobId, reason: reviewed.reason };
    }, lockOptions);
  }

  async abandon(workspace: string, stageId: string) {
    const id = requireStageId(stageId);
    const root = await canonicalDirectory(workspace);
    const store = await jobDirectory(root, storage, false);
    return withFileLock(join(store, 'claims.lock'), async () => {
      const directory = await jobDirectory(store, [id], false);
      const { jobId } = await readManifest(directory, id);
      if (!jobId) return abandonStage(store, directory, id);
      const abandoned = await this.stop.whileStopped(root, id, jobId, () => abandonStage(store, directory, id));
      if (abandoned.outcome === 'verified') return abandoned.value;
      return { stage_id: id, status: 'blocked', job_id: jobId, reason: abandoned.reason };
    }, lockOptions);
  }
}

async function inspectFiles(root: string, directory: string, id: string, files: StagedFile[], jobId?: string) {
  const identity = { stage_id: id, ...(jobId && { job_id: jobId, stop_scope: 'job_object' }) };
  const staged = await jobDirectory(directory, [workspaceName], false);
  if (!await withinScope(staged, '', files.map(file => file.path))) return { ...identity, status: 'scope_rejected' };
  const drifted: string[] = [];
  const updated: string[] = [];
  const missing: string[] = [];
  for (const baseline of files) {
    const { path } = baseline;
    if (!await matchesOriginal(root, baseline)) drifted.push(path);
    const stagedFile = fileRecord(path, await readScopedFile(staged, path));
    if (stagedFile.hash !== baseline.hash || stagedFile.mode !== baseline.mode) {
      (stagedFile.hash === null ? missing : updated).push(path);
    }
  }
  const status = drifted.length ? 'drift_blocked' : jobId ? 'verified_stopped' : 'staged';
  return { ...identity, status, updated, missing, drifted };
}

async function abandonStage(store: string, directory: string, id: string) {
  const abandoned = join(store, `.abandoned-${id}`);
  // Remove the claim atomically before recursing, so an interrupted cleanup
  // cannot leave a partial manifest blocking unrelated prepares.
  await renameWithRetry(directory, abandoned);
  const cleanupPending = await removeStage(store, abandoned).then(() => false, () => true);
  return { stage_id: id, status: 'abandoned', cleanup_pending: cleanupPending };
}

async function checkedStageDirectory(directory: string, files: StagedFile[]) {
  const staged = await jobDirectory(directory, [workspaceName], false);
  if (!await withinScope(staged, '', files.map(file => file.path))) {
    throw new RuntimeError('The Relay stage contains files outside its scope.');
  }
  return staged;
}

function requireStageId(value: string) {
  const id = relayJobIdentifier(value);
  if (!id) throw new RuntimeError('A Relay stage ID must contain 16 lowercase hexadecimal characters.');
  return id;
}

function normalizeScope(paths: readonly string[]): string[] {
  if (!paths.length || paths.length > maxAllowedFiles) throw new RuntimeError('Provide between 1 and 128 allowed file paths.');
  const normalized: string[] = [];
  const directories = new Map<string, string>();
  for (const value of paths) {
    if (typeof value !== 'string' || Buffer.byteLength(value) > 1024) throw new RuntimeError('Invalid Relay stage file path.');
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

async function assertUnclaimed(store: string, paths: string[]) {
  for (const entry of await localDirectory(store)) {
    const id = relayJobIdentifier(entry.name);
    if (!id) continue;
    const directory = await jobDirectory(store, [id], false);
    const { files } = await readManifest(directory, id);
    if (files.some(file => paths.some(path => pathsOverlap(path, file.path)))) {
      throw new RuntimeError(`An allowed file overlaps active Relay stage ${id}.`);
    }
  }
}

async function readManifest(directory: string, id: string): Promise<StageManifest> {
  const { bytes } = await readBoundedFile(join(directory, manifestName), { maxBytes: manifestBytes, whole: true, stable: true });
  const invalid = () => new RuntimeError('Invalid Relay staging manifest.');
  let manifest: Record<string, unknown> | undefined;
  try {
    manifest = object(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw invalid();
  }
  if (manifest?.kind !== manifestKind || manifest.version !== 1 || manifest.id !== id || !Array.isArray(manifest.files) ||
      manifest.files.length > maxAllowedFiles) throw invalid();
  const jobId = relayJobIdentifier(manifest.job_id);
  if (manifest.job_id !== undefined && !jobId) throw invalid();
  const files = manifest.files.map((value: unknown) => {
    const file = object(value);
    if (typeof file?.path !== 'string') throw invalid();
    const { path, hash, mode } = file;
    if (hash === null && mode === null) return { path, hash, mode };
    if (typeof hash !== 'string' || !digest.test(hash) || typeof mode !== 'number' ||
        !Number.isInteger(mode) || mode < 0 || mode > 0o777) throw invalid();
    return { path, hash, mode };
  });
  const paths = normalizeScope(files.map(file => file.path));
  if (paths.some((path, index) => path !== files[index]?.path)) throw invalid();
  return { files, jobId };
}

async function readScopedFile(root: string, path: string) {
  const parts = path.split('/');
  let target: string;
  try {
    const parent = await jobDirectory(root, parts.slice(0, -1), false);
    target = join(parent, parts.at(-1)!);
    if (!(await lstat(target)).isFile()) throw new RuntimeError('Relay stage paths must name regular files.');
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    return;
  }
  if (relative(target, await realpath(target)) !== '') throw new RuntimeError('Relay stage files must remain inside their workspace.');
  const { bytes, info } = await readBoundedFile(target, { maxBytes: maxFileBytes, whole: true, stable: true });
  return { bytes, mode: info.mode & 0o777 };
}

function fileRecord(path: string, file: { bytes: Buffer; mode: number } | undefined): StagedFile {
  return { path, hash: file ? hash(file.bytes) : null, mode: file?.mode ?? null };
}

async function matchesOriginal(root: string, baseline: StagedFile): Promise<boolean> {
  const current = await readScopedFile(root, baseline.path).then(file => fileRecord(baseline.path, file)).catch(() => undefined);
  return !!current && current.hash === baseline.hash && current.mode === baseline.mode;
}

async function withinScope(root: string, prefix: string, paths: string[]): Promise<boolean> {
  const directory = prefix ? await jobDirectory(root, prefix.split('/'), false) : root;
  for (const entry of await localDirectory(directory)) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile() && paths.includes(path)) continue;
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
