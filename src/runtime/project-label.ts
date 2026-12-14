import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, join, posix, resolve, win32 } from 'node:path';
import { redactCredentials } from './private-text';

const maxDirectories = 64;
const maxGitMarkerBytes = 4096;
const maxWorkspaceLabelEntries = 512;
const workspaceLabelTtlMs = 60_000;
const workspaceLabelCache = new Map<string, { label: string | undefined; expiresAt: number }>();

export function clearWorkspaceLabelCache(): void {
  workspaceLabelCache.clear();
}

export function validProjectLabel(value: unknown): value is string {
  return typeof value === 'string' && value !== '.' && value !== '..' && value.trim() === value &&
    /^[\p{L}\p{M}\p{N}_. -]{1,80}$/u.test(value);
}

/** Extracts the validated folder basename from an absolute path without touching the filesystem. */
export function folderLabel(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4096 || value.includes('\0')) return;
  const paths = /^[a-z]:|^\\\\/i.test(value) ? win32 : posix;
  if (!paths.isAbsolute(value)) return;
  const label = paths.basename(value);
  if (validProjectLabel(label)) return label;
}

/**
 * Resolves a workspace path to its display project label.
 * When the path exists locally inside a Git repository or linked Git worktree,
 * prefers the parent repository root name so parallel worktrees roll up under one project.
 */
export function workspaceLabel(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4096 || value.includes('\0')) return;
  const windows = /^[a-z]:|^\\\\/i.test(value);
  const paths = windows ? win32 : posix;
  if (!paths.isAbsolute(value)) return;
  const label = folderLabel(value);
  // Foreign and UNC paths can identify a folder without probing the local filesystem.
  if (windows !== (process.platform === 'win32') || /^[/\\]{2}/.test(value)) return label;
  const normalized = windows ? win32.resolve(value) : posix.normalize(value);
  const cacheKey = windows ? normalized.toLowerCase() : normalized;
  const now = Date.now();
  const cached = workspaceLabelCache.get(cacheKey);
  if (cached && now < cached.expiresAt) {
    workspaceLabelCache.delete(cacheKey);
    workspaceLabelCache.set(cacheKey, cached);
    return cached.label;
  }
  const canonical = canonicalDirectory(normalized);
  const root = canonical && repositoryRoot(canonical);
  const repoLabel = root ? folderLabel(root) : undefined;
  const resolved = repoLabel && redactCredentials(repoLabel) === repoLabel ? repoLabel : label;
  workspaceLabelCache.delete(cacheKey);
  if (workspaceLabelCache.size >= maxWorkspaceLabelEntries) {
    const oldest = workspaceLabelCache.keys().next().value;
    if (oldest !== undefined) workspaceLabelCache.delete(oldest);
  }
  workspaceLabelCache.set(cacheKey, { label: resolved, expiresAt: now + workspaceLabelTtlMs });
  return resolved;
}

export function canonicalDirectory(path: string): string | undefined {
  try {
    const directory = realpathSync.native(path);
    if (/^[/\\]{2}/.test(directory) || !lstatSync(directory).isDirectory()) return;
    return directory;
  } catch {
    return;
  }
}

export function repositoryRoot(folder: string): string | undefined {
  let directory = folder;
  for (let depth = 0; depth < maxDirectories; depth++) {
    const marker = join(directory, '.git');
    const info = gitMarkerInfo(marker);
    if (info?.isDirectory()) return directory;
    if (info?.isFile()) {
      const pointer = /^gitdir: (.+)$/.exec(readGitMarker(marker) ?? '')?.[1];
      return pointer ? linkedRepository(pointer, directory) ?? directory : undefined;
    }
    const parent = dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

function gitMarkerInfo(path: string) {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return;
  }
}

function linkedRepository(pointer: string, directory: string): string | undefined {
  if (pointer.includes('\0') || /^[/\\]{2}/.test(pointer)) return;
  const gitdir = resolve(directory, pointer);
  const worktrees = dirname(gitdir);
  const common = dirname(worktrees);
  if (basename(worktrees) !== 'worktrees' || basename(common) !== '.git' || !canonicalDirectory(gitdir)) return;
  return canonicalDirectory(dirname(common));
}

function readGitMarker(path: string): string | undefined {
  let file: number | undefined;
  try {
    file = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    const info = fstatSync(file);
    if (!info.isFile() || info.size > maxGitMarkerBytes) return;
    const bytes = Buffer.alloc(maxGitMarkerBytes + 1);
    const count = readSync(file, bytes);
    if (count <= maxGitMarkerBytes) return bytes.toString('utf8', 0, count).trimEnd();
  } catch {
    return;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}
