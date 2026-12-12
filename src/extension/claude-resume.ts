import { relative } from 'node:path';
import * as vscode from 'vscode';
import { ClaudeSessionSource, type ClaudeResumeLocation } from '../runtime/analytics/claude-session-source';
import { claudeHome } from '../runtime/paths';
import { resolveClaudeCommand } from '../runtime/sources/claude-command';
import { canonicalDirectory } from '../runtime/workspace-paths';
import type { ClaudeResumeTarget } from '../shared/analytics-rpc';

const extensionId = 'anthropic.claude-code';

export class ClaudeResume {
  private pending: AbortController | undefined;

  constructor(private readonly sessions: Pick<ClaudeSessionSource, 'resumeLocation'> = new ClaudeSessionSource(),
    private readonly command = resolveClaudeCommand, private readonly primaryProfile = claudeHome) {}

  async open(sessionKey: string, target: ClaudeResumeTarget, permitted: () => boolean): Promise<string | undefined> {
    if (!permitted()) return;
    this.cancel();
    if (!vscode.workspace.isTrusted) return 'Trust this workspace before resuming a Claude session.';
    const request = new AbortController();
    this.pending = request;
    const current = () => this.pending === request && !request.signal.aborted && permitted() && vscode.workspace.isTrusted;
    try {
      const location = await this.sessions.resumeLocation(sessionKey, request.signal);
      if (!current()) return;
      if (!location) return 'No resumable local Claude session with an available project folder was found.';
      return await (target === 'cli' ? this.openTerminal(location, current) : this.openExtension(location, current));
    } catch {
      if (current()) return 'Claude Code could not resume this session.';
    } finally {
      if (this.pending === request) this.pending = undefined;
    }
  }

  cancel(): void {
    this.pending?.abort();
    this.pending = undefined;
  }

  private async openTerminal({ id, cwd, profile }: ClaudeResumeLocation, current: () => boolean): Promise<string | undefined> {
    const command = await this.command();
    if (!current()) return;
    if (!command) return 'Install the Claude Code CLI and add it to PATH to resume in the terminal.';
    vscode.window.createTerminal({
      name: 'Claude Code: Resume', shellPath: command.executable, shellArgs: [...command.args, '--resume', id],
      cwd, env: { CLAUDE_CONFIG_DIR: profile },
    }).show();
  }

  private async openExtension({ id, cwd, profile }: ClaudeResumeLocation, current: () => boolean): Promise<string | undefined> {
    if (!vscode.extensions.getExtension(extensionId)) return 'Install or enable the Claude Code extension to resume there.';
    if (!await sameDirectory(this.primaryProfile(), profile)) {
      return current() ? 'This session is in another Claude profile. Use Resume in terminal.' : undefined;
    }
    // The URI handler searches the open project and may open a new chat for an unknown session.
    const directories = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
    const matched = (await Promise.all(directories.map(folder => sameDirectory(folder.uri.fsPath, cwd)))).some(Boolean);
    if (!current()) return;
    if (!matched) return 'Open the session’s project folder in VS Code or use Resume in terminal.';
    const uri = vscode.Uri.from({ scheme: vscode.env.uriScheme, authority: extensionId, path: '/open',
      query: new URLSearchParams({ session: id }).toString() });
    if (!await vscode.env.openExternal(uri) && current()) return 'VS Code could not open the Claude Code resume link.';
  }
}

async function sameDirectory(path: string, canonical: string): Promise<boolean> {
  const resolved = await canonicalDirectory(path).catch(() => undefined);
  return resolved !== undefined && relative(resolved, canonical) === '';
}
