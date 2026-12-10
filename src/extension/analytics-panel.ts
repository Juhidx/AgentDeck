import * as vscode from 'vscode';
import { UsageAnalyticsCoordinator } from '../runtime/analytics/coordinator';
import { createUsageAnalyticsRegistry } from '../runtime/analytics/registry';
import { AnalyticsStateStore } from '../runtime/analytics/state';
import type { AnalyticsCapabilities, ProviderAnalyticsSnapshot } from '../shared/analytics';
import { defaultAnalyticsPreferences } from '../shared/analytics-preferences';
import { DEFAULT_PROVIDER_ORDER, type Provider } from '../shared/providers';
import { parseAnalyticsOpenTarget, parseAnalyticsWebviewMessage,
  type AnalyticsExtensionToWebview } from '../shared/rpc';

export const analyticsViewType = 'agentDeck.usageAnalytics';
const title = 'AgentDeck: Usage Analytics';
const refreshIntervalMs = 60_000;
const unknownCapabilities: AnalyticsCapabilities = {
  tokens: false, costs: false, sessions: false, projects: false, content: false, branches: false, quotaHistory: false,
};

type AnalyticsReader = Pick<UsageAnalyticsCoordinator, 'hydrate' | 'snapshot' | 'refresh' | 'cancel' | 'dispose'>;

interface PanelSession {
  panel: vscode.WebviewPanel;
  reader: AnalyticsReader;
  provider: Provider;
  preferences: ReturnType<typeof defaultAnalyticsPreferences>;
  disposables: vscode.Disposable[];
  visible: boolean;
  ready: boolean;
  revision: number;
  pass?: AbortController;
  timer?: NodeJS.Timeout;
}

export class AnalyticsPanel implements vscode.WebviewPanelSerializer, vscode.Disposable {
  private session: PanelSession | undefined;

  constructor(private readonly extensionUri: vscode.Uri, private readonly enabled: () => boolean,
    private readonly createReader: () => AnalyticsReader = () => new UsageAnalyticsCoordinator(createUsageAnalyticsRegistry()),
    private readonly state: Pick<AnalyticsStateStore, 'preferences'> = new AnalyticsStateStore()) {}

  open(input?: unknown): void {
    if (!this.enabled()) return;
    const target = parseAnalyticsOpenTarget(input ?? {});
    if (!target) return;
    if (this.session) {
      if (target.provider) this.selectProvider(this.session, target.provider);
      this.session.panel.reveal(this.session.panel.viewColumn);
      return;
    }
    const panel = vscode.window.createWebviewPanel(analyticsViewType, title, vscode.ViewColumn.Active,
      { retainContextWhenHidden: false });
    this.attach(panel, target.provider);
  }

  async deserializeWebviewPanel(panel: vscode.WebviewPanel, input: unknown): Promise<void> {
    if (!this.enabled() || this.session) {
      panel.dispose();
      return;
    }
    this.attach(panel, parseAnalyticsOpenTarget(input)?.provider);
  }

  dispose(): void {
    const session = this.session;
    if (!session) return;
    this.release(session);
    session.panel.dispose();
  }

  private attach(panel: vscode.WebviewPanel, provider: Provider = 'codex'): void {
    const media = vscode.Uri.joinPath(this.extensionUri, 'media', 'analytics');
    const webview = panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: [media] };
    const session: PanelSession = {
      panel, reader: this.createReader(), provider, preferences: defaultAnalyticsPreferences(),
      disposables: [], visible: panel.visible, ready: false, revision: 0,
    };
    this.session = session;
    session.disposables = [
      panel.onDidDispose(() => this.release(session)),
      panel.onDidChangeViewState(() => {
        if (session.visible === panel.visible) return;
        session.visible = panel.visible;
        if (panel.visible) {
          if (session.ready) this.startRefresh(session);
        } else {
          this.stopRefresh(session);
        }
      }),
      webview.onDidReceiveMessage((input: unknown) => this.receive(session, input)),
    ];
    const script = webview.asWebviewUri(vscode.Uri.joinPath(media, 'analytics.js'));
    webview.html = analyticsHtml(webview.cspSource, script.toString());
  }

  private release(session: PanelSession): void {
    if (this.session !== session) return;
    this.session = undefined;
    this.stopRefresh(session);
    session.reader.dispose();
    for (const disposable of session.disposables) disposable.dispose();
  }

  private receive(session: PanelSession, input: unknown): void {
    if (!this.isVisible(session)) return;
    const request = parseAnalyticsWebviewMessage(input);
    if (!request) return;
    if (request.type === 'analytics:ready') {
      session.ready = true;
      this.sendInit(session);
      this.startRefresh(session);
      return;
    }
    if (!session.ready) return;
    if (request.type === 'analytics:selectProvider' && request.provider !== 'compare') {
      this.selectProvider(session, request.provider);
    }
    if (request.type === 'analytics:refresh' && (!request.provider || request.provider === session.provider)) {
      this.startRefresh(session, true);
    }
    if (request.type === 'analytics:cancelIndexing' && (!request.provider || request.provider === session.provider)) {
      this.stopRefresh(session);
      this.post(session, { type: 'analytics:feedback', scope: 'indexing', level: 'info', message: 'Indexing paused.' });
    }
  }

  private isVisible(session: PanelSession): boolean {
    return this.session === session && session.panel.visible && this.enabled();
  }

  private selectProvider(session: PanelSession, provider: Provider): void {
    if (session.provider === provider) return;
    this.stopRefresh(session);
    session.provider = provider;
    this.post(session, { type: 'analytics:navigate', provider });
    const cached = session.reader.snapshot(provider);
    if (cached) this.sendSnapshot(session, cached);
    this.startRefresh(session);
  }

  private sendInit(session: PanelSession): void {
    const snapshots: Partial<Record<Provider, ProviderAnalyticsSnapshot>> = {};
    for (const provider of DEFAULT_PROVIDER_ORDER) {
      const cached = session.reader.snapshot(provider);
      if (cached) snapshots[provider] = cached;
    }
    const capabilities = Object.fromEntries(DEFAULT_PROVIDER_ORDER.map(provider =>
      [provider, snapshots[provider]?.capabilities ?? unknownCapabilities])) as Record<Provider, AnalyticsCapabilities>;
    this.post(session, { type: 'analytics:init', activeProvider: session.provider,
      activeAccountId: 'all', activeTab: 'today', accountsByProvider: { codex: [], claude: [], antigravity: [] },
      snapshots, preferences: session.preferences, capabilities });
  }

  private sendSnapshot(session: PanelSession, snapshot: ProviderAnalyticsSnapshot): void {
    this.post(session, { type: 'analytics:snapshot', provider: snapshot.provider, accountId: 'all',
      snapshot, dataRevision: ++session.revision });
  }

  private stopRefresh(session: PanelSession): void {
    clearTimeout(session.timer);
    delete session.timer;
    if (!session.pass) return;
    session.pass.abort();
    delete session.pass;
    session.reader.cancel(session.provider);
  }

  private startRefresh(session: PanelSession, manual = false): void {
    if (!session.ready || !this.isVisible(session) || session.pass) return;
    clearTimeout(session.timer);
    delete session.timer;
    const pass = new AbortController();
    session.pass = pass;
    const provider = session.provider;
    const isCurrent = () => this.isVisible(session) && session.pass === pass && session.provider === provider;
    void this.refresh(session, provider, pass.signal, isCurrent, manual).catch(() => {
      if (isCurrent()) this.post(session, { type: 'analytics:feedback', scope: 'indexing', level: 'error',
        message: 'Could not load usage analytics. Try refreshing.' });
    }).finally(() => {
      if (!isCurrent()) return;
      delete session.pass;
      if (session.preferences.autoRefreshExplorer) {
        session.timer = setTimeout(() => this.startRefresh(session), refreshIntervalMs);
      }
    });
  }

  private async refresh(session: PanelSession, provider: Provider, signal: AbortSignal,
    isCurrent: () => boolean, manual: boolean): Promise<void> {
    const preferences = await this.state.preferences();
    if (!isCurrent()) return;
    session.preferences = preferences;
    this.post(session, { type: 'analytics:preferences', preferences });
    if (!session.reader.snapshot(provider)) {
      const cached = await session.reader.hydrate(provider, signal);
      if (!isCurrent()) return;
      if (cached) this.sendSnapshot(session, cached);
    }
    if (!manual && !preferences.autoRefreshExplorer) return;
    const snapshot = await session.reader.refresh(provider, progress => {
      if (isCurrent()) this.post(session, { type: 'analytics:progress', provider, progress });
    });
    if (snapshot && isCurrent()) this.sendSnapshot(session, snapshot);
  }

  private post(session: PanelSession, message: AnalyticsExtensionToWebview): void {
    if (session.ready && this.isVisible(session)) {
      void Promise.resolve(session.panel.webview.postMessage(message)).catch(() => undefined);
    }
  }
}

function analyticsHtml(source: string, script: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${source};">
  <title>Usage Analytics</title>
</head>
<body>
  <main>
    <h1>Usage Analytics</h1>
    <label for="provider">Provider</label>
    <select id="provider" disabled></select>
    <button id="refresh" type="button" disabled>Refresh</button>
    <button id="cancel" type="button" disabled>Pause indexing</button>
    <p id="status" role="status">Loading usage analytics…</p>
    <p id="summary"></p>
  </main>
  <script type="module" src="${script}"></script>
</body>
</html>`;
}
