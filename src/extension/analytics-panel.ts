import * as vscode from 'vscode';
import { AccountIndexStore } from '../runtime/accounts/index-store';
import { UsageAnalyticsCoordinator } from '../runtime/analytics/coordinator';
import { createUsageAnalyticsRegistry } from '../runtime/analytics/registry';
import { AnalyticsStateStore } from '../runtime/analytics/state';
import { agentDeckHome } from '../runtime/paths';
import { multiAccountProviders, type AccountSummary, type MultiAccountProvider } from '../shared/accounts';
import type { AnalyticsCapabilities, ProviderAnalyticsSnapshot } from '../shared/analytics';
import { isAnalyticsCalendarTab, type AnalyticsCalendarTab } from '../shared/analytics-rpc';
import { defaultAnalyticsPreferences } from '../shared/analytics-preferences';
import { DEFAULT_PROVIDER_ORDER, type Provider } from '../shared/providers';
import { parseAnalyticsOpenTarget, parseAnalyticsWebviewMessage,
  type AnalyticsExtensionToWebview, type AnalyticsOpenTarget } from '../shared/rpc';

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
  tab: AnalyticsCalendarTab;
  accountId: string;
  preferredAccountId: string;
  accounts: Record<MultiAccountProvider, AccountSummary[]>;
  accountRead?: symbol;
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
    private readonly state: Pick<AnalyticsStateStore, 'preferences'> = new AnalyticsStateStore(),
    private readonly readAccounts: (provider: MultiAccountProvider) => Promise<AccountSummary[]> =
      async provider => (await new AccountIndexStore(agentDeckHome(), provider).list()).accounts) {}

  open(input?: unknown): void {
    if (!this.enabled()) return;
    const target = parseAnalyticsOpenTarget(input ?? {});
    if (!target) return;
    if (this.session) {
      if (target.provider) this.selectProvider(this.session, target.provider, target.accountId);
      if (isAnalyticsCalendarTab(target.tab)) this.selectTab(this.session, target.tab);
      this.session.panel.reveal(this.session.panel.viewColumn);
      return;
    }
    const panel = vscode.window.createWebviewPanel(analyticsViewType, title, vscode.ViewColumn.Active,
      { retainContextWhenHidden: false });
    this.attach(panel, target);
  }

  async deserializeWebviewPanel(panel: vscode.WebviewPanel, input: unknown): Promise<void> {
    if (!this.enabled() || this.session) {
      panel.dispose();
      return;
    }
    this.attach(panel, parseAnalyticsOpenTarget(input) ?? {});
  }

  dispose(): void {
    const session = this.session;
    if (!session) return;
    this.release(session);
    session.panel.dispose();
  }

  private attach(panel: vscode.WebviewPanel, target: AnalyticsOpenTarget): void {
    const media = vscode.Uri.joinPath(this.extensionUri, 'media', 'analytics');
    const webview = panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: [media] };
    const session: PanelSession = {
      panel, reader: this.createReader(), provider: target.provider ?? 'codex',
      tab: isAnalyticsCalendarTab(target.tab) ? target.tab : 'today',
      accountId: 'all', preferredAccountId: target.accountId ?? 'all',
      accounts: { codex: [], claude: [], antigravity: [] }, preferences: defaultAnalyticsPreferences(),
      disposables: [], visible: panel.visible, ready: false, revision: 0,
    };
    this.session = session;
    session.disposables = [
      panel.onDidDispose(() => this.release(session)),
      panel.onDidChangeViewState(() => {
        if (session.visible === panel.visible) return;
        session.visible = panel.visible;
        if (panel.visible) {
          if (session.ready) {
            this.loadAccounts(session);
            this.startRefresh(session);
          }
        } else {
          delete session.accountRead;
          this.stopRefresh(session);
        }
      }),
      webview.onDidReceiveMessage((input: unknown) => this.receive(session, input)),
    ];
    const script = webview.asWebviewUri(vscode.Uri.joinPath(media, 'analytics.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(media, 'analytics.css'));
    webview.html = analyticsHtml(webview.cspSource, script.toString(), style.toString());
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
      this.loadAccounts(session);
      this.startRefresh(session);
      return;
    }
    if (!session.ready) return;
    if (request.type === 'analytics:selectProvider' && request.provider !== 'compare') {
      this.selectProvider(session, request.provider);
    }
    if (request.type === 'analytics:selectAccount' && request.provider === session.provider) {
      this.selectAccount(session, request.accountId);
    }
    if (request.type === 'analytics:selectTab' && isAnalyticsCalendarTab(request.tab)) {
      this.selectTab(session, request.tab);
    }
    if (request.type === 'analytics:refresh' && (!request.provider || request.provider === session.provider)) {
      this.loadAccounts(session);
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

  private selectProvider(session: PanelSession, provider: Provider, accountId?: string): void {
    const changed = session.provider !== provider;
    if (!changed && accountId === undefined) return;
    if (changed) this.stopRefresh(session);
    session.provider = provider;
    session.preferredAccountId = accountId ?? 'all';
    session.accountId = this.hasAccount(session, session.preferredAccountId) ? session.preferredAccountId : 'all';
    this.post(session, { type: 'analytics:navigate', provider, accountId: session.accountId });
    const cached = session.reader.snapshot(provider);
    if (cached) this.sendSnapshot(session, cached);
    this.loadAccounts(session);
    if (changed) this.startRefresh(session);
  }

  private hasAccount(session: PanelSession, accountId: string): boolean {
    const provider = multiAccountProviders.find(candidate => candidate === session.provider);
    return accountId === 'all' || Boolean(provider && session.accounts[provider].some(account => account.accountId === accountId));
  }

  private selectAccount(session: PanelSession, accountId: string): void {
    if (!this.hasAccount(session, accountId)) return;
    session.preferredAccountId = accountId;
    session.accountId = accountId;
    this.post(session, { type: 'analytics:navigate', provider: session.provider, accountId });
  }

  private selectTab(session: PanelSession, tab: AnalyticsCalendarTab): void {
    session.tab = tab;
    this.post(session, { type: 'analytics:navigate', tab });
  }

  private loadAccounts(session: PanelSession): void {
    const provider = multiAccountProviders.find(candidate => candidate === session.provider);
    if (!provider || !session.ready || !this.isVisible(session)) return;
    const read = Symbol();
    session.accountRead = read;
    const current = () => session.accountRead === read && session.provider === provider && this.isVisible(session);
    void this.readAccounts(provider).then(accounts => {
      if (!current()) return;
      session.accounts[provider] = accounts;
      const { preferredAccountId } = session;
      session.accountId = this.hasAccount(session, preferredAccountId) ? preferredAccountId : 'all';
      session.preferredAccountId = session.accountId;
      this.post(session, { type: 'analytics:accounts', provider, accounts, activeAccountId: session.accountId });
    }).catch(() => {
      if (current()) this.post(session, { type: 'analytics:feedback', scope: 'accounts', level: 'warn',
        message: 'Saved accounts could not be loaded.' });
    });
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
      activeAccountId: session.accountId, activeTab: session.tab, accountsByProvider: session.accounts,
      snapshots, preferences: session.preferences, capabilities });
  }

  private sendSnapshot(session: PanelSession, snapshot: ProviderAnalyticsSnapshot): void {
    this.post(session, { type: 'analytics:snapshot', provider: snapshot.provider, accountId: session.accountId,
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

function analyticsHtml(source: string, script: string, style: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${source}; style-src ${source};">
  <link rel="stylesheet" href="${style}">
  <title>Usage Analytics</title>
</head>
<body>
  <main>
    <header class="analytics-header">
      <h1>Usage Analytics</h1>
      <div class="analytics-actions">
        <p id="status" role="status">Loading usage analytics…</p>
        <button id="refresh" type="button" disabled>Refresh</button>
        <button id="cancel" type="button" disabled>Pause indexing</button>
      </div>
    </header>
    <div id="providers" role="tablist" aria-label="Usage provider"></div>
    <div id="accounts" role="group" aria-label="Saved accounts" hidden></div>
    <p id="account-scope" hidden></p>
    <section id="provider-panel" role="tabpanel">
      <div id="view-tabs" role="tablist" aria-label="Usage time range" hidden></div>
      <section id="analytics-view"></section>
    </section>
  </main>
  <script type="module" src="${script}"></script>
</body>
</html>`;
}
