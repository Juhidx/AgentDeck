import * as vscode from 'vscode';
import type { SealedExportPreview } from '../runtime/analytics/exporter';
import { readHttpJson } from '../runtime/http';

export interface GitHubPublishTarget {
  repo: string;
  branch: string;
  path: string;
}

export interface GitHubPublishOptions {
  beforeUpload?: () => boolean;
}

export interface GitHubPublishResult {
  status: 'published' | 'cancelled' | 'rejected' | 'error';
  message: string;
  htmlUrl?: string;
}

export type GitHubFetch = typeof fetch;

export interface GitHubPublisherDeps {
  getSession?: () => Promise<{ accessToken: string } | undefined>;
  confirm?: (message: string, confirmLabel: string) => Promise<boolean>;
  fetch?: GitHubFetch;
}

const apiBase = 'https://api.github.com';
const requestTimeoutMs = 15_000;
const maxGitHubResponseBytes = 512 * 1024;
const repoSegmentPattern = /^[A-Za-z0-9._-]+$/;

export class GitHubHeatmapPublisher {
  private readonly getSession: () => Promise<{ accessToken: string } | undefined>;
  private readonly confirm: (message: string, confirmLabel: string) => Promise<boolean>;
  private readonly fetchImpl: GitHubFetch;

  constructor(deps: GitHubPublisherDeps = {}) {
    this.getSession = deps.getSession ?? (() =>
      Promise.resolve(vscode.authentication.getSession('github', ['public_repo'], { createIfNone: true })));
    this.confirm = deps.confirm ?? (async (message, confirmLabel) => {
      const choice = await vscode.window.showWarningMessage(message, { modal: true }, confirmLabel);
      return choice === confirmLabel;
    });
    this.fetchImpl = deps.fetch ?? fetch;
  }

  async publish(
    sealed: SealedExportPreview,
    target: GitHubPublishTarget,
    options?: GitHubPublishOptions,
  ): Promise<GitHubPublishResult> {
    const repoParts = target.repo.split('/');
    const [owner, repo] = repoParts;
    const pathSegments = target.path.split('/');
    if (repoParts.length !== 2 || !owner || !repo ||
        owner === '.' || owner === '..' || repo === '.' || repo === '..' ||
        !repoSegmentPattern.test(owner) || !repoSegmentPattern.test(repo) ||
        !target.branch || /[\s\0]/.test(target.branch) || target.branch.includes('..') ||
        !target.path || target.path.includes('\\') ||
        pathSegments.some(segment => !segment || segment === '.' || segment === '..')) {
      return { status: 'rejected', message: 'Invalid GitHub repository, branch, or file path.' };
    }

    let session: { accessToken: string } | undefined;
    try {
      session = await this.getSession();
    } catch {
      return { status: 'error', message: 'GitHub sign-in was cancelled or unavailable.' };
    }
    if (!session?.accessToken) {
      return { status: 'cancelled', message: 'GitHub sign-in is required to publish.' };
    }

    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${session.accessToken}`,
      'User-Agent': 'AgentDeck',
      'X-GitHub-Api-Version': '2022-11-28',
    };

    const repoResponse = await this.fetchWithTimeout(
      `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      { method: 'GET', headers },
    );
    if (!repoResponse) {
      return { status: 'error', message: 'Could not reach GitHub to verify repository visibility.' };
    }
    if (!repoResponse.ok) {
      await repoResponse.body?.cancel().catch(() => undefined);
      return { status: 'rejected', message: `Repository ${target.repo} was not accessible (HTTP ${repoResponse.status}).` };
    }
    const repoInfo = await readHttpJson(repoResponse, maxGitHubResponseBytes).catch(() => undefined) as { private?: unknown } | undefined;
    if (repoInfo?.private !== false) {
      return { status: 'rejected', message: 'GitHub Publish is restricted to public repositories. Private repositories are refused.' };
    }

    const confirmLabel = 'Publish to Public Repo';
    const confirmed = await this.confirm(
      `Publish sealed export (${sealed.bytes.byteLength.toLocaleString()} bytes) to public repository ${target.repo} on branch "${target.branch}" at "${target.path}"?`,
      confirmLabel,
    );
    if (!confirmed) {
      return { status: 'cancelled', message: 'GitHub publish cancelled.' };
    }
    if (options?.beforeUpload && !options.beforeUpload()) {
      return { status: 'rejected', message: 'Export preview became stale while awaiting confirmation. Generate a fresh preview before publishing.' };
    }

    const encodedPath = target.path.split('/').map(encodeURIComponent).join('/');
    const contentsUrl = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`;
    let existingSha: string | undefined;
    const headResponse = await this.fetchWithTimeout(`${contentsUrl}?ref=${encodeURIComponent(target.branch)}`, {
      method: 'GET',
      headers,
    });
    if (!headResponse) {
      return { status: 'error', message: 'Network error while checking existing file on GitHub.' };
    }
    if (headResponse.ok) {
      const existing = await readHttpJson(headResponse, maxGitHubResponseBytes).catch(() => undefined) as { sha?: unknown } | undefined;
      if (typeof existing?.sha === 'string') existingSha = existing.sha;
    } else if (headResponse.status === 404) {
      await headResponse.body?.cancel().catch(() => undefined);
    } else {
      await headResponse.body?.cancel().catch(() => undefined);
      return { status: 'error', message: `Could not check target path on GitHub (HTTP ${headResponse.status}).` };
    }

    if (options?.beforeUpload && !options.beforeUpload()) {
      return { status: 'rejected', message: 'Export preview became stale before upload. Generate a fresh preview before publishing.' };
    }

    const putResponse = await this.fetchWithTimeout(contentsUrl, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: `Update AgentDeck analytics export (${sealed.format})`,
        content: sealed.bytes.toString('base64'),
        branch: target.branch,
        ...(existingSha && { sha: existingSha }),
      }),
    });
    if (!putResponse) {
      return { status: 'error', message: 'Network error while uploading the sealed preview to GitHub.' };
    }
    if (!putResponse.ok) {
      await putResponse.body?.cancel().catch(() => undefined);
      return { status: 'error', message: `GitHub rejected the upload (HTTP ${putResponse.status}).` };
    }
    const payload = await readHttpJson(putResponse, maxGitHubResponseBytes).catch(() => undefined) as { content?: { html_url?: unknown } } | undefined;
    const htmlUrl = typeof payload?.content?.html_url === 'string' ? payload.content.html_url : undefined;
    return {
      status: 'published',
      message: `Published sealed export to ${target.repo} (${target.branch}:${target.path}).`,
      ...(htmlUrl && { htmlUrl }),
    };
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    timer.unref?.();
    try {
      return await this.fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal });
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}
