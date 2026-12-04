import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { errorCode } from '../runtime/files';
import { StagedRelayWorkspaces } from '../runtime/relay/staged-workspaces';
import type { RelayReviewResult } from '../shared/rpc';

interface ReviewTarget {
  workspace: string;
  stageId: string;
  jobId: string;
}

const scheme = 'agentdeck-relay-review';

export class RelayReview implements vscode.Disposable {
  private readonly content = new Map<string, string>();
  private provider: vscode.Disposable | undefined;
  private reviewing = false;
  private disposed = false;

  constructor(
    private readonly stages: Pick<StagedRelayWorkspaces, 'inspect' | 'reviewFile'> = new StagedRelayWorkspaces(),
    private readonly chooseFile = (paths: string[], title: string) =>
      vscode.window.showQuickPick(paths, { title, placeHolder: 'Choose a changed file' }),
  ) {}

  async open(resolveTarget: () => Promise<ReviewTarget | undefined>): Promise<RelayReviewResult['outcome']> {
    if (this.reviewing || this.disposed) return 'unavailable';
    this.reviewing = true;
    try {
      const target = await resolveTarget();
      if (!target) return 'unavailable';
      const { workspace, stageId, jobId } = target;
      const stage = await this.stages.inspect(workspace, stageId, jobId);
      if (stage.status !== 'verified_stopped' && stage.status !== 'drift_blocked') return 'unavailable';
      const paths = [...stage.updated, ...stage.missing];
      if (!paths.length) return 'unchanged';
      const title = stage.drifted.length ? 'Review Relay changes against current originals' : 'Review Relay changes';
      const path = await this.chooseFile(paths, title);
      if (!path) return 'dismissed';
      if (this.disposed || !await resolveTarget()) return 'unavailable';
      const snapshot = await this.stages.reviewFile(workspace, stageId, jobId, path);
      switch (snapshot.status) {
        case 'available':
          return await this.diff(path, snapshot) ? 'opened' : 'unavailable';
        case 'unsupported_content':
        case 'unchanged':
          return snapshot.status;
        default:
          return 'unavailable';
      }
    } catch (error) {
      return errorCode(error) === 'ENOENT' ? 'unavailable' : 'failed';
    } finally {
      this.reviewing = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.provider?.dispose();
    this.content.clear();
  }

  private async diff(path: string, snapshot: {
    before: string; after: string; beforeMode: number | null; afterMode: number | null; originalDrifted: boolean;
  }) {
    if (this.disposed) return false;
    this.provider ??= vscode.workspace.registerTextDocumentContentProvider(scheme, {
      provideTextDocumentContent: uri => this.content.get(uri.toString()),
    });
    const nonce = randomBytes(8).toString('hex');
    const original = snapshot.originalDrifted ? 'Current original (changed since staging)' : 'Original';
    const before = vscode.Uri.from({ scheme, path: `/${original}/${path}`, query: nonce });
    const after = vscode.Uri.from({ scheme, path: `/Staged/${path}`, query: nonce });
    this.content.set(before.toString(), snapshot.before);
    this.content.set(after.toString(), snapshot.after);
    const detail = snapshot.beforeMode === null ? ' (new file)' : snapshot.afterMode === null ? ' (deleted file)' :
      snapshot.beforeMode !== snapshot.afterMode ? ` (mode ${snapshot.beforeMode.toString(8)} → ${snapshot.afterMode.toString(8)})` : '';
    try {
      // The editor loads two private, read-only snapshots while opening the diff.
      await Promise.all([vscode.workspace.openTextDocument(before), vscode.workspace.openTextDocument(after)]);
      if (this.disposed) return false;
      const title = snapshot.originalDrifted ? 'Relay changes against current original' : 'Relay changes';
      await vscode.commands.executeCommand('vscode.diff', before, after, `${path}${detail} — ${title}`);
      return true;
    } finally {
      this.content.delete(before.toString());
      this.content.delete(after.toString());
    }
  }
}
