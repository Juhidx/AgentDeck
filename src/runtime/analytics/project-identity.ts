import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { multiAccountProviders, type MultiAccountProvider } from '../../shared/accounts';
import type { AnalyticsPreferences } from '../../shared/analytics';
import type { Provider } from '../../shared/providers';
import { AccountIndexStore } from '../accounts/index-store';
import { readBoundedFile, readBoundedTextSync } from '../files';
import { agentDeckHome } from '../paths';
import { canonicalDirectory, folderLabel, repositoryRoot, validProjectLabel } from '../project-label';

const execFileAsync = promisify(execFile);
const maxGitPointerBytes = 64 * 1024;
const maxGitConfigBytes = 256 * 1024;

export interface PortableProjectIdentity {
  projectKey: string;
  label: string;
}

export interface GroupedProjectSource {
  handle: string;
  folderLabel: string;
  repository?: { handle: string; label: string; portableKey?: string };
}

export interface ResolvedProjectIdentity {
  handle: string;
  label: string;
  portableKey?: string;
}

export interface ProjectedProjectAttribution {
  display: ResolvedProjectIdentity;
  canonical: ResolvedProjectIdentity;
}

/**
 * Resolves both the display project attribution (honoring `projectGrouping`)
 * and the canonical repo-level attribution used by portable export/overlay so
 * changing UI grouping never alters portable project keys or entry digests.
 */
export function resolveGroupedProjectIdentity(
  project: GroupedProjectSource | undefined,
  grouping: AnalyticsPreferences['projectGrouping'],
  flatHandle: string,
  unattributedHandle: string,
): ProjectedProjectAttribution {
  if (!project) {
    const unattributed: ResolvedProjectIdentity = { handle: unattributedHandle, label: 'Unattributed' };
    return { display: unattributed, canonical: unattributed };
  }
  const canonical: ResolvedProjectIdentity = project.repository
    ? project.repository
    : { handle: project.handle, label: project.folderLabel };
  if (grouping === 'flat') {
    return { display: { handle: flatHandle, label: 'All projects' }, canonical };
  }
  if (grouping === 'repo' && project.repository) {
    return { display: project.repository, canonical };
  }
  const portableKey = project.repository?.portableKey && project.folderLabel === project.repository.label
    ? project.repository.portableKey
    : undefined;
  return {
    display: { handle: project.handle, label: project.folderLabel, ...(portableKey && { portableKey }) },
    canonical,
  };
}

export interface AccountOwnershipState {
  myAccountKeys: Set<string>;
  activeAccountKeys: Map<Provider, string>;
}

export class AccountOwnershipResolver {
  private readonly customSavedReader: boolean;

  constructor(
    private readonly readSavedAccounts?: (provider: MultiAccountProvider) => Promise<readonly string[]>,
    private readonly readActiveAccount?: (provider: MultiAccountProvider) => Promise<string | undefined>,
  ) {
    this.customSavedReader = readSavedAccounts !== undefined;
  }

  static ownerAccountKey(provider: Provider, canonicalAccountId: string): string {
    const trimmed = canonicalAccountId.trim();
    if (!trimmed) return 'unattributed';
    const digest = createHash('sha256')
      .update(`agentdeck-account:v1:${provider}:${trimmed}`)
      .digest('hex')
      .slice(0, 24);
    return `${provider}:${digest}`;
  }

  static entryDigest(provider: Provider, immutableSessionId: string): string {
    return createHash('sha256')
      .update(`agentdeck-entry:v1:${provider}:${immutableSessionId}`)
      .digest('hex')
      .slice(0, 24);
  }

  async resolveMyAccountKeys(extraIds?: ReadonlyMap<Provider, readonly string[]>): Promise<Set<string>> {
    const { myAccountKeys } = await this.resolveOwnership(extraIds);
    return myAccountKeys;
  }

  async resolveActiveAccountKeys(): Promise<Map<Provider, string>> {
    const { activeAccountKeys } = await this.resolveOwnership();
    return activeAccountKeys;
  }

  async resolveOwnership(extraIds?: ReadonlyMap<Provider, readonly string[]>): Promise<AccountOwnershipState> {
    const myAccountKeys = new Set<string>();
    const activeAccountKeys = new Map<Provider, string>();
    const results = await Promise.all(multiAccountProviders.map(async provider => {
      if (this.customSavedReader) {
        const [ids, activeId] = await Promise.all([
          this.readSavedAccounts!(provider),
          this.readActiveAccount ? this.readActiveAccount(provider) : Promise.resolve(undefined),
        ]);
        return { provider, ids, activeId };
      }
      const listed = await new AccountIndexStore(agentDeckHome(), provider).list().catch(() => ({
        accounts: [],
        activeAccountId: undefined,
      }));
      const ids = listed.accounts.map(account => account.accountId);
      const activeId = this.readActiveAccount
        ? await this.readActiveAccount(provider)
        : (listed.activeAccountId ?? listed.accounts.find(account => account.isActive)?.accountId);
      return { provider, ids, activeId };
    }));
    for (const { provider, ids, activeId } of results) {
      for (const id of ids) {
        if (id) myAccountKeys.add(AccountOwnershipResolver.ownerAccountKey(provider, id));
      }
      if (activeId) {
        const activeKey = AccountOwnershipResolver.ownerAccountKey(provider, activeId);
        if (activeKey !== 'unattributed') activeAccountKeys.set(provider, activeKey);
      }
    }
    if (extraIds) {
      for (const [provider, ids] of extraIds) {
        for (const id of ids) {
          if (id) myAccountKeys.add(AccountOwnershipResolver.ownerAccountKey(provider, id));
        }
      }
    }
    return { myAccountKeys, activeAccountKeys };
  }
}

export class GitProjectResolver {
  static canonicalizeRemoteUrl(rawUrl: string): string | undefined {
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > 1024 || trimmed.includes('\0')) return undefined;
    // scp-like syntax: git@github.com:Owner/Repo.git
    const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):(.+)$/.exec(trimmed);
    if (scp && !trimmed.includes('://')) {
      const host = scp[1]!.toLowerCase();
      const path = scp[2]!.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
      return path ? `${host}/${path}` : undefined;
    }
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      const path = parsed.pathname.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
      if (!host || !path) return undefined;
      return `${host}/${path}`;
    } catch {
      return undefined;
    }
  }

  static projectKeyFromRemote(rawUrl: string): string | undefined {
    const canonical = GitProjectResolver.canonicalizeRemoteUrl(rawUrl);
    if (!canonical) return undefined;
    const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 24);
    return `git:${digest}`;
  }

  async resolve(workspacePath: string): Promise<PortableProjectIdentity> {
    const fallbackLabel = folderLabel(workspacePath) ?? 'project';
    const canonical = canonicalDirectory(workspacePath);
    if (!canonical) {
      return { projectKey: `folder:${fallbackLabel}`, label: fallbackLabel };
    }
    const repoRoot = repositoryRoot(canonical);
    if (!repoRoot) {
      const label = folderLabel(canonical) ?? fallbackLabel;
      return { projectKey: `folder:${label}`, label };
    }
    const label = folderLabel(repoRoot) ?? fallbackLabel;
    const safeLabel = validProjectLabel(label) ? label : 'project';

    const remoteUrl = await this.readOriginRemote(repoRoot);
    if (remoteUrl) {
      const key = GitProjectResolver.projectKeyFromRemote(remoteUrl);
      if (key) return { projectKey: key, label: safeLabel };
    }

    const rootCommit = await this.readRootCommit(repoRoot);
    if (rootCommit) {
      return { projectKey: `git-root:${rootCommit}`, label: safeLabel };
    }

    return { projectKey: `folder:${safeLabel}`, label: safeLabel };
  }

  private async readOriginRemote(repoRoot: string): Promise<string | undefined> {
    const gitPath = join(repoRoot, '.git');
    let configPath = join(gitPath, 'config');
    try {
      const info = await lstat(gitPath);
      if (info.isFile()) {
        const text = (await readBoundedFile(gitPath, { maxBytes: maxGitPointerBytes, whole: true })).bytes.toString('utf8');
        const match = /^gitdir:\s*(.+)$/m.exec(text);
        const pointer = match?.[1]?.trim();
        if (pointer && isSafeGitPointer(pointer)) {
          const gitDir = resolve(repoRoot, pointer);
          configPath = join(gitDir, 'config');
          const commondir = await readBoundedFile(join(gitDir, 'commondir'), { maxBytes: maxGitPointerBytes, whole: true })
            .then(result => result.bytes.toString('utf8').trim())
            .catch(() => undefined);
          if (commondir && isSafeGitPointer(commondir)) {
            configPath = join(resolve(gitDir, commondir), 'config');
          }
        }
      } else if (!info.isDirectory()) {
        return undefined;
      }
      const config = (await readBoundedFile(configPath, { maxBytes: maxGitConfigBytes, whole: true })).bytes.toString('utf8');
      return parseOriginRemoteUrl(config);
    } catch {
      return undefined;
    }
  }

  private async readRootCommit(repoRoot: string): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync('git', ['rev-list', '--max-parents=0', 'HEAD'], {
        cwd: repoRoot,
        timeout: 2000,
        windowsHide: true,
      });
      const first = stdout.trim().split(/\r?\n/)[0]?.trim().toLowerCase();
      return first && /^[a-f0-9]{7,64}$/.test(first) ? first : undefined;
    } catch {
      return undefined;
    }
  }
}

export function resolvePortableProjectKeySync(repoRoot: string): string | undefined {
  const remoteUrl = readOriginRemoteSync(repoRoot);
  if (remoteUrl) {
    const key = GitProjectResolver.projectKeyFromRemote(remoteUrl);
    if (key) return key;
  }
  const rootCommit = readRootCommitSync(repoRoot);
  return rootCommit ? `git-root:${rootCommit}` : undefined;
}

export function isSafeGitPointer(pointer: string): boolean {
  return Boolean(pointer) && !pointer.includes('\0') && !/^[/\\]{2}/.test(pointer);
}

function readOriginRemoteSync(repoRoot: string): string | undefined {
  const gitPath = join(repoRoot, '.git');
  let configPath = join(gitPath, 'config');
  try {
    const info = lstatSync(gitPath);
    if (info.isFile()) {
      const text = readBoundedTextSync(gitPath, maxGitPointerBytes);
      const match = text ? /^gitdir:\s*(.+)$/m.exec(text) : null;
      const pointer = match?.[1]?.trim();
      if (pointer && isSafeGitPointer(pointer)) {
        const gitDir = resolve(repoRoot, pointer);
        configPath = join(gitDir, 'config');
        const commondir = readBoundedTextSync(join(gitDir, 'commondir'), maxGitPointerBytes)?.trim();
        if (commondir && isSafeGitPointer(commondir)) {
          configPath = join(resolve(gitDir, commondir), 'config');
        }
      }
    } else if (!info.isDirectory()) {
      return undefined;
    }
    const config = readBoundedTextSync(configPath, maxGitConfigBytes);
    return config ? parseOriginRemoteUrl(config) : undefined;
  } catch {
    return undefined;
  }
}

function readRootCommitSync(repoRoot: string): string | undefined {
  try {
    const stdout = execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], {
      cwd: repoRoot,
      timeout: 1500,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const first = stdout.trim().split(/\r?\n/)[0]?.trim().toLowerCase();
    return first && /^[a-f0-9]{7,64}$/.test(first) ? first : undefined;
  } catch {
    return undefined;
  }
}

export function parseOriginRemoteUrl(configText: string): string | undefined {
  let inOrigin = false;
  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      // Git config section names are case-insensitive while subsection names ("origin") are case-sensitive.
      inOrigin = /^\[[rR][eE][mM][oO][tT][eE]\s+"origin"\](?:\s*[#;].*)?$/.test(line);
      continue;
    }
    if (!inOrigin) continue;
    const match = /^url\s*=\s*(.+)$/i.exec(line);
    if (match?.[1]) {
      const rawValue = match[1].trim();
      const quoted = /^"((?:\\.|[^"\\])*)"(?:\s*(?:[#;].*)?)?$/.exec(rawValue);
      const value = quoted?.[1] !== undefined
        ? quoted[1].replace(/\\(["\\])/g, '$1').trim()
        : rawValue.replace(/\s+[#;].*$/, '').trim();
      if (value) return value;
    }
  }
  return undefined;
}
