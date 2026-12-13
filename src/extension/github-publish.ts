import * as vscode from 'vscode';
import type { SealedExportPreview } from '../runtime/analytics/exporter';

export interface GitHubPublishTarget {
  repo: string;
  branch: string;
  path: string;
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

  async publish(sealed: SealedExportPreview, target: GitHubPublishTarget): Promise<GitHubPublishResult> {
    const [owner, repo] = target.repo.split('/');
    if (!owner || !repo || !target.branch || !target.path || target.path.includes('..') || target.path.startsWith('/')) {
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
      return { status: 'rejected', message: `Repository ${target.repo} was not accessible (HTTP ${repoResponse.status}).` };
    }
    const repoInfo = await repoResponse.json().catch(() => undefined) as { private?: unknown } | undefined;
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

    const encodedPath = target.path.split('/').map(encodeURIComponent).join('/');
    const contentsUrl = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`;
    let existingSha: string | undefined;
    const headResponse = await this.fetchWithTimeout(`${contentsUrl}?ref=${encodeURIComponent(target.branch)}`, {
      method: 'GET',
      headers,
    });
    if (headResponse?.ok) {
      const existing = await headResponse.json().catch(() => undefined) as { sha?: unknown } | undefined;
      if (typeof existing?.sha === 'string') existingSha = existing.sha;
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
      return { status: 'error', message: `GitHub rejected the upload (HTTP ${putResponse.status}).` };
    }
    const payload = await putResponse.json().catch(() => undefined) as { content?: { html_url?: unknown } } | undefined;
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
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}
