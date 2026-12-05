import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { errorCode } from '../runtime/files';
import { readRelayLogTails, type RelayLogsTarget } from '../runtime/relay/job-logs';
import type { RelayLogsResult } from '../shared/rpc';

const scheme = 'agentdeck-relay-logs';

export class RelayLogs implements vscode.Disposable {
  private readonly content = new Map<string, string>();
  private provider: vscode.Disposable | undefined;
  private opening = false;
  private disposed = false;

  async open(resolveTarget: () => Promise<RelayLogsTarget | undefined>): Promise<RelayLogsResult['outcome']> {
    if (this.opening || this.disposed) return 'unavailable';
    this.opening = true;
    try {
      const target = await resolveTarget();
      if (!target) return 'unavailable';
      const tails = await readRelayLogTails(target);
      if (!tails || !await resolveTarget() || this.disposed) return 'unavailable';
      if (!tails.length) return 'empty';
      const header = 'Relay log snapshot. Known credential patterns are redacted. Output may contain private content.';
      const sections = tails.map(({ stream, text, clipped }) =>
        [`--- ${stream} ---`, ...(clipped ? ['[Earlier output omitted]'] : []), text].join('\n'));
      return await this.show(target.jobId, [header, ...sections].join('\n\n')) ? 'opened' : 'unavailable';
    } catch (error) {
      return errorCode(error) === 'ENOENT' ? 'unavailable' : 'failed';
    } finally {
      this.opening = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.provider?.dispose();
    this.content.clear();
  }

  private async show(jobId: string, text: string): Promise<boolean> {
    this.provider ??= vscode.workspace.registerTextDocumentContentProvider(scheme, {
      provideTextDocumentContent: uri => this.content.get(uri.toString()),
    });
    const uri = vscode.Uri.from({ scheme, path: `/Relay logs ${jobId}.txt`, query: randomBytes(8).toString('hex') });
    this.content.set(uri.toString(), text);
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      if (this.disposed) return false;
      await vscode.window.showTextDocument(document, { preview: true });
      return true;
    } finally {
      this.content.delete(uri.toString());
    }
  }
}
