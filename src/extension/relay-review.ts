import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { errorCode } from '../runtime/files';
import { StagedRelayWorkspaces } from '../runtime/relay/staged-workspaces';
import type { RelayAbandonResult, RelayApplyResult, RelayReviewResult } from '../shared/rpc';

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
    private readonly stages: Pick<StagedRelayWorkspaces, 'inspect' | 'reviewFile' | 'apply' | 'planAbandon' | 'abandon'> =
      new StagedRelayWorkspaces(),
    private readonly chooseFile = (paths: string[], title: string) =>
      vscode.window.showQuickPick(paths, { title, placeHolder: 'Choose a changed file' }),
  ) {}

  async open(resolveTarget: () => Promise<ReviewTarget | undefined>): Promise<RelayReviewResult['outcome']> {
    return this.runStageAction(async () => {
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
    });
  }

  async apply(resolveTarget: () => Promise<ReviewTarget | undefined>): Promise<RelayApplyResult['outcome']> {
    return this.runStageAction(async () => {
      const target = await resolveTarget();
      if (!target) return 'unavailable';
      const { workspace, stageId, jobId } = target;
      const stage = await this.stages.inspect(workspace, stageId, jobId);
      if (stage.status === 'applied' || stage.status === 'drift_blocked' || stage.status === 'scope_rejected') return stage.status;
      if (stage.status === 'interrupted') return 'recovery_required';
      if (stage.status !== 'verified_stopped' || !stage.review_revision) return 'unavailable';
      const paths = [...stage.updated.map(path => `Write ${path}`), ...stage.missing.map(path => `Delete ${path}`)];
      if (!paths.length) return 'unchanged';
      const confirm = 'Apply Changes';
      const answer = await vscode.window.showWarningMessage('Apply these Relay changes to the original workspace?',
        { modal: true, detail: [workspace, '', ...paths].join('\n') }, confirm);
      if (answer !== confirm) return 'dismissed';
      if (this.disposed || !await resolveTarget()) return 'unavailable';
      const result = await this.stages.apply(workspace, stageId, stage.missing, { jobId, reviewRevision: stage.review_revision });
      if (result.status === 'scope_rejected') return 'scope_rejected';
      if (result.status === 'applied' || result.status === 'drift_blocked' || result.status === 'rolled_back') return result.status;
      if (result.status === 'interrupted' || ('reason' in result && result.reason === 'recovery_required')) return 'recovery_required';
      if ('reason' in result && (result.reason === 'review_changed' || result.reason === 'deletion_review_required')) {
        return 'review_changed';
      }
      return result.status === 'blocked' ? 'unavailable' : 'failed';
    });
  }

  async abandon(resolveTarget: () => Promise<ReviewTarget | undefined>): Promise<RelayAbandonResult['outcome']> {
    return this.runStageAction(async () => {
      const target = await resolveTarget();
      if (!target) return 'unavailable';
      const { workspace, stageId, jobId } = target;
      const plan = await this.stages.planAbandon(workspace, stageId, jobId);
      if (plan.status === 'blocked') return abandonBlockOutcome(plan.reason);
      const confirm = 'Abandon Stage';
      const answer = await vscode.window.showWarningMessage('Discard this Relay stage and release its file claims?',
        { modal: true, detail: `${workspace}\n\nStage ${stageId}. This discards the staged copies.` }, confirm);
      if (answer !== confirm) return 'dismissed';
      if (this.disposed || !await resolveTarget()) return 'unavailable';
      const result = await this.stages.abandon(workspace, stageId, jobId);
      if (result.status === 'blocked') return abandonBlockOutcome(result.reason);
      return result.cleanup_pending ? 'cleanup_pending' : 'abandoned';
    });
  }

  dispose(): void {
    this.disposed = true;
    this.provider?.dispose();
    this.content.clear();
  }

  private async runStageAction<T extends string>(action: () => Promise<T>): Promise<T | 'unavailable' | 'failed'> {
    if (this.reviewing || this.disposed) return 'unavailable';
    this.reviewing = true;
    try {
      return await action();
    } catch (error) {
      return errorCode(error) === 'ENOENT' ? 'unavailable' : 'failed';
    } finally {
      this.reviewing = false;
    }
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

function abandonBlockOutcome(reason: string): 'already_applied' | 'recovery_required' | 'unavailable' {
  return reason === 'already_applied' || reason === 'recovery_required' ? reason : 'unavailable';
}
