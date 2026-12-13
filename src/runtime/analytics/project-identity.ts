import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { multiAccountProviders, type MultiAccountProvider } from '../../shared/accounts';
import type { Provider } from '../../shared/providers';
import { AccountIndexStore } from '../accounts/index-store';
import { agentDeckHome } from '../paths';
import { canonicalDirectory, folderLabel, repositoryRoot, validProjectLabel } from '../project-label';

const execFileAsync = promisify(execFile);

export interface PortableProjectIdentity {
  projectKey: string;
  label: string;
}

export class AccountOwnershipResolver {
  constructor(
    private readonly readSavedAccounts: (provider: MultiAccountProvider) => Promise<readonly string[]> = async provider => {
      const listed = await new AccountIndexStore(agentDeckHome(), provider).list().catch(() => ({ accounts: [] }));
      return listed.accounts.map(account => account.accountId);
    },
  ) {}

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
    const keys = new Set<string>();
    for (const provider of multiAccountProviders) {
      const ids = await this.readSavedAccounts(provider);
      for (const id of ids) {
        if (id) keys.add(AccountOwnershipResolver.ownerAccountKey(provider, id));
      }
    }
    if (extraIds) {
      for (const [provider, ids] of extraIds) {
        for (const id of ids) {
          if (id) keys.add(AccountOwnershipResolver.ownerAccountKey(provider, id));
        }
      }
    }
    return keys;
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
        const text = await readFile(gitPath, 'utf8');
        const match = /^gitdir:\s*(.+)$/m.exec(text);
        if (match?.[1]) {
          const gitDir = resolve(repoRoot, match[1].trim());
          configPath = join(gitDir, 'config');
          const commondir = await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => undefined);
          if (commondir?.trim()) {
            configPath = join(resolve(gitDir, commondir.trim()), 'config');
          }
        }
      }
      const config = await readFile(configPath, 'utf8');
      const originSection = /\[remote\s+"origin"\]([\s\S]*?)(?=\n\[|$)/.exec(config)?.[1];
      const urlMatch = /^\s*url\s*=\s*(.+)$/m.exec(originSection ?? '');
      return urlMatch?.[1]?.trim();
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
