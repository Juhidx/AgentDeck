import { createHmac } from 'node:crypto';
import { posix, win32 } from 'node:path';
import type { ClaudeProjectAttribution } from '../../shared/analytics';
import { redactCredentials } from '../private-text';
import { canonicalDirectory, folderLabel, repositoryRoot } from '../project-label';
import { resolvePortableProjectKeySync } from './project-identity';

const maxDirectories = 64;
const maxCachedPaths = 4096;

export class ClaudeProjectResolver {
  private readonly folders = new Map<string, { handle: string; attribution: ClaudeProjectAttribution }>();
  private readonly portableKeys = new Map<string, string | undefined>();

  constructor(private readonly namespace: string) {}

  resolve(value: unknown): { handle: string; attribution: ClaudeProjectAttribution } | undefined {
    if (typeof value !== 'string' || value.includes('\0')) return;
    const label = folderLabel(value);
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
    const repositoryLabel = root ? folderLabel(root) : undefined;
    const portableKey = root && repositoryLabel && redactCredentials(repositoryLabel) === repositoryLabel
      ? this.portableKeyFor(root)
      : undefined;
    const project = {
      handle: this.handle(`folder\0${windows ? folder.toLowerCase() : folder}`),
      attribution: {
        folderLabel: label,
        ...(root && repositoryLabel && redactCredentials(repositoryLabel) === repositoryLabel && {
          repository: {
            handle: this.handle(`repository\0${windows ? root.toLowerCase() : root}`),
            label: repositoryLabel,
            ...(portableKey && { portableKey }),
          },
        }),
      },
    };
    if (this.folders.size < maxCachedPaths) this.folders.set(value, project);
    return project;
  }

  private portableKeyFor(repoRoot: string): string | undefined {
    if (this.portableKeys.has(repoRoot)) return this.portableKeys.get(repoRoot);
    const key = resolvePortableProjectKeySync(repoRoot);
    if (this.portableKeys.size < maxCachedPaths) this.portableKeys.set(repoRoot, key);
    return key;
  }

  private handle(identity: string): string {
    return createHmac('sha256', this.namespace).update('project\0').update(identity).digest('hex');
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
