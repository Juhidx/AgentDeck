import { randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { relayJobIdentifier } from '../../shared/events';
import { recursiveCleanup, sweepStaleArtifacts } from '../artifact-cleanup';
import { errorCode, hash, json, localDirectory, object, readBoundedFile, renameWithRetry, RuntimeError,
  writeAtomically } from '../files';
import { withFileLock } from '../locks';
import { canonicalDirectory, jobDirectory } from './workspace-paths';

interface StagedFile {
  path: string;
  hash: string | null;
  mode: number | null;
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

/** Provides isolated staging and inspection before a stage is handed to a runner. */
export class StagedRelayWorkspaces {
  async prepare(workspace: string, allowedFiles: readonly string[]) {
    const paths = normalizeScope(allowedFiles);
    const root = await canonicalDirectory(workspace);
    const store = await jobDirectory(root, storage, true);
    return withFileLock(join(store, 'claims.lock'), async () => {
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

  async inspect(workspace: string, stageId: string) {
    const id = requireStageId(stageId);
    const root = await canonicalDirectory(workspace);
    const store = await jobDirectory(root, storage, false);
    return withFileLock(join(store, 'claims.lock'), async () => {
      const directory = await jobDirectory(store, [id], false);
      const files = await readManifest(directory, id);
      const staged = await jobDirectory(directory, [workspaceName], false);
      if (!await withinScope(staged, '', files.map(file => file.path))) {
        return { stage_id: id, status: 'scope_rejected' };
      }
      const drifted: string[] = [];
      const updated: string[] = [];
      const missing: string[] = [];
      for (const baseline of files) {
        const { path } = baseline;
        const original = await readScopedFile(root, path).then(file => fileRecord(path, file)).catch(() => undefined);
        if (!original || original.hash !== baseline.hash || original.mode !== baseline.mode) drifted.push(path);
        const stagedFile = fileRecord(path, await readScopedFile(staged, path));
        if (stagedFile.hash !== baseline.hash || stagedFile.mode !== baseline.mode) {
          (stagedFile.hash === null ? missing : updated).push(path);
        }
      }
      return { stage_id: id, status: drifted.length ? 'drift_blocked' : 'staged', updated, missing, drifted };
    }, lockOptions);
  }

  async abandon(workspace: string, stageId: string) {
    const id = requireStageId(stageId);
    const store = await jobDirectory(await canonicalDirectory(workspace), storage, false);
    return withFileLock(join(store, 'claims.lock'), async () => {
      const directory = await jobDirectory(store, [id], false);
      await readManifest(directory, id);
      const abandoned = join(store, `.abandoned-${id}`);
      // Remove the claim atomically before recursing, so an interrupted cleanup
      // cannot leave a partial manifest blocking unrelated prepares.
      await renameWithRetry(directory, abandoned);
      const cleanupPending = await removeStage(store, abandoned).then(() => false, () => true);
      return { stage_id: id, status: 'abandoned', cleanup_pending: cleanupPending };
    }, lockOptions);
  }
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
    const owned = await readManifest(directory, id);
    if (owned.some(file => paths.some(path => pathsOverlap(path, file.path)))) {
      throw new RuntimeError(`An allowed file overlaps active Relay stage ${id}.`);
    }
  }
}

async function readManifest(directory: string, id: string): Promise<StagedFile[]> {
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
  return files;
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
