import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import { ClaudeConversationReader, conversationRoundLimit, type ConversationExcerpt } from '../runtime/analytics/claude-conversation';

const viewType = 'agentDeck.conversationViewer';
const title = 'AgentDeck: Claude Conversation';
const stylesheet = `
body { margin: 0; padding: 1.25rem; font-family: var(--vscode-font-family, sans-serif); }
main { max-inline-size: 70rem; margin-inline: auto; }
h1 { font-size: 1.4rem; }
h2 { font-size: 1.1rem; }
h3 { font-size: 0.9rem; }
article { border-block-start: 1px solid var(--vscode-panel-border, currentColor); margin-block-start: 1rem; }
pre { font-family: inherit; margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.notice { color: var(--vscode-descriptionForeground, inherit); }
`;
const styleDigest = createHash('sha256').update(stylesheet).digest('base64');

type ConversationResult = 'opened' | 'unavailable' | 'unreadable' | 'cancelled';

export class ConversationViewer implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private pending: AbortController | undefined;

  constructor(private readonly reader: Pick<ClaudeConversationReader, 'read'> = new ClaudeConversationReader()) {}

  async open(sessionKey: string, permitted: () => boolean): Promise<ConversationResult> {
    if (!permitted()) return 'cancelled';
    this.cancel();
    const request = new AbortController();
    this.pending = request;
    const current = () => this.pending === request && !request.signal.aborted && permitted();
    try {
      const excerpt = await this.reader.read(sessionKey, request.signal);
      if (!current()) return 'cancelled';
      if (!excerpt) return 'unavailable';
      const existing = this.panel;
      const panel = existing ?? vscode.window.createWebviewPanel(viewType, title, vscode.ViewColumn.Beside,
        { enableScripts: false, enableCommandUris: false, localResourceRoots: [], retainContextWhenHidden: false });
      if (!existing) {
        this.panel = panel;
        panel.onDidDispose(() => { if (this.panel === panel) this.panel = undefined; });
      }
      panel.webview.html = conversationHtml(excerpt);
      if (existing) panel.reveal(panel.viewColumn);
      return 'opened';
    } catch {
      return current() ? 'unreadable' : 'cancelled';
    } finally {
      if (this.pending === request) this.pending = undefined;
    }
  }

  cancel(): void {
    this.pending?.abort();
    this.pending = undefined;
  }

  dispose(): void {
    this.cancel();
    const panel = this.panel;
    this.panel = undefined;
    panel?.dispose();
  }
}

function conversationHtml(excerpt: ConversationExcerpt): string {
  const rounds = excerpt.rounds.slice(-conversationRoundLimit).map(({ prompt, reply }, index) =>
    `<article><h2>Round ${index + 1}</h2><h3>You</h3><pre>${escapeHtml(prompt)}</pre>` +
    (reply ? `<h3>Claude</h3><pre>${escapeHtml(reply)}</pre>` : '') + '</article>').join('\n');
  const notice = excerpt.limited || excerpt.rounds.length > conversationRoundLimit
    ? '<p class="notice">This excerpt is limited to the latest readable rounds. Some text may be omitted.</p>' : '';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'sha256-${styleDigest}'; base-uri 'none'; form-action 'none'">
<title>${title}</title><style>${stylesheet}</style></head>
<body><main><h1>Claude Conversation</h1>${notice}${rounds}</main></body></html>`;
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
