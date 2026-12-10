import { createHmac } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, join, posix, resolve, win32 } from 'node:path';
import type { ClaudeProjectAttribution } from '../../shared/analytics';
import { redactCredentials } from '../private-text';
import { workspaceLabel } from '../project-label';

const maxDirectories = 64;
const maxGitMarkerBytes = 4096;
const maxCachedPaths = 4096;

export class ClaudeProjectResolver {
  private readonly folders = new Map<string, { handle: string; attribution: ClaudeProjectAttribution }>();

  constructor(private readonly namespace: string) {}

  resolve(value: unknown): { handle: string; attribution: ClaudeProjectAttribution } | undefined {
    if (typeof value !== 'string' || value.includes('\0')) return;
    const label = workspaceLabel(value);
    if (!label || redactCredentials(label) !== label) return;
    const cached = this.folders.get(value);
    if (cached) return cached;

    const windows = /^[a-z]:|^\\\\/i.test(value);
    const path = windows ? win32.resolve(value) : posix.normalize(value);
    // Foreign and UNC paths can identify a folder without probing the local filesystem.
    const local = windows === (process.platform === 'win32') && !/^[/\\]{2}/.test(value);
    const canonical = local ? canonicalDirectory(path) : undefined;
    const folder = canonical ?? (local && windows ? resolveMissingWindowsFolder(path) : path);
    const root = canonical && repositoryRoot(canonical);
    const repositoryLabel = root ? workspaceLabel(root) : undefined;
    const project = {
      handle: this.handle(`folder\0${windows ? folder.toLowerCase() : folder}`),
      attribution: {
        folderLabel: label,
        ...(root && repositoryLabel && redactCredentials(repositoryLabel) === repositoryLabel &&
          { repository: { handle: this.handle(`repository\0${windows ? root.toLowerCase() : root}`), label: repositoryLabel } }),
      },
    };
    if (this.folders.size < maxCachedPaths) this.folders.set(value, project);
    return project;
  }

  private handle(identity: string): string {
    return createHmac('sha256', this.namespace).update('project\0').update(identity).digest('hex');
  }
}

function canonicalDirectory(path: string): string | undefined {
  try {
    const directory = realpathSync.native(path);
    if (/^[/\\]{2}/.test(directory) || !lstatSync(directory).isDirectory()) return;
    return directory;
  } catch {
    return;
  }
}

function resolveMissingWindowsFolder(path: string): string {
  // An existing parent can still resolve a Windows short name or junction after the project is deleted.
  let directory = path;
  const missing: string[] = [];
  for (let depth = 0; depth < maxDirectories; depth++) {
    const parent = win32.dirname(directory);
    if (parent === directory) break;
    missing.unshift(win32.basename(directory));
    const canonical = canonicalDirectory(parent);
    if (canonical) return win32.join(canonical, ...missing);
    directory = parent;
  }
  return path;
}

function repositoryRoot(folder: string): string | undefined {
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
