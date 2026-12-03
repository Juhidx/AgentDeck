import * as vscode from 'vscode';
import { object } from '../runtime/files';
import { titleKey } from '../runtime/session-titles';
import { AccountPanelMessage } from '../shared/accounts';
import { AccountQuotaCardSnapshot, QuotaPace, QuotaSample, SavedQuotasUpdate, UsageQuotaSnapshot,
  calculateQuotaPace, quotaSeriesKey } from '../shared/quotas';
import { ActivityPanel } from './activity';

type DashboardQuota = UsageQuotaSnapshot & { pace?: Partial<Record<string, QuotaPace>> };

export class Dashboard implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly refreshRequested = new vscode.EventEmitter<void>();
  readonly onRefresh = this.refreshRequested.event;
  private readonly accountActionRequested = new vscode.EventEmitter<unknown>();
  readonly onAccountAction = this.accountActionRequested.event;
  private view: vscode.WebviewView | undefined;
  private viewDisposables: vscode.Disposable[] = [];
  private readonly quotas = new Map<UsageQuotaSnapshot['provider'], DashboardQuota>();
  private savedQuotas: SavedQuotasUpdate | undefined;
  private accountActionBusy = false;
  private readonly activity: ActivityPanel;
  private readonly titleSettings = vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('agentDeck.live')) this.loadTitleOptions();
    if (event.affectsConfiguration('agentDeck.antigravity.dataDirectory')) this.activity.resetTitles();
  });

  constructor(private readonly extensionUri: vscode.Uri, antigravityRoots: () => string[]) {
    this.activity = new ActivityPanel(message => {
      if (this.view) void this.view.webview.postMessage(message);
    }, antigravityRoots);
    this.loadTitleOptions();
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.releaseView();
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    let ready = false;
    const messages = view.webview.onDidReceiveMessage((message: unknown) => {
      if (message === 'ready') {
        ready = true;
        this.sendSnapshot();
        this.activity.setVisible(view.visible);
      }
      if (message === 'copilot-sign-in') void vscode.commands.executeCommand('agentDeck.copilot.signIn');
      if (message === 'title-settings') void vscode.commands.executeCommand('workbench.action.openSettings', 'agentDeck.live');
      const request = object(message);
      if (request?.type === 'quotas:refresh') this.refreshRequested.fire();
      if (ready && this.view === view &&
          (request?.type === 'accounts:action' || request?.type === 'accounts:read' || request?.type === 'accounts:patchPolicy')) {
        this.accountActionRequested.fire(request);
      }
      if (request?.type === 'select-tab' && typeof request.tab === 'string') this.activity.selectTab(request.tab);
      if (ready && this.view === view && request?.type === 'save-alert-settings') {
        void this.activity.saveSettings(request.settings, reply => {
          if (this.view === view) void view.webview.postMessage(reply);
        });
      }
      if (ready && this.view === view && request?.type === 'live:dismissSession') void this.activity.dismissRow(request);
    });
    const visibility = view.onDidChangeVisibility(() => {
      if (this.view === view && ready) {
        this.activity.setVisible(view.visible);
        if (view.visible) this.publishContextTitles();
      }
    });
    const disposal = view.onDidDispose(() => { if (this.view === view) this.releaseView(); });
    this.viewDisposables = [messages, visibility, disposal];

    const script = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'dashboard.js'));
    const accounts = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'accounts.js'));
    const activity = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'activity.js'));
    const style = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'dashboard.css'));
    view.webview.html = dashboardHtml(view.webview.cspSource, script.toString(), accounts.toString(), activity.toString(), style.toString());
  }

  updateSavedAccounts(readings: { card: AccountQuotaCardSnapshot; history: QuotaSample[] }[]): void {
    const cards = readings.map(({ card, history }) => {
      const pace: Partial<Record<string, QuotaPace>> = {};
      if (card.observedAt) {
        for (const window of card.windows) {
          const estimate = calculateQuotaPace(window, card.observedAt, history);
          if (estimate) pace[quotaSeriesKey(window)] = estimate;
        }
      }
      return { ...card, pace };
    });
    this.savedQuotas = { type: 'quotas:update', cards, updatedAt: new Date().toISOString() };
    if (this.view) void this.view.webview.postMessage(this.savedQuotas);
  }

  update(snapshot: UsageQuotaSnapshot, history: readonly QuotaSample[] = []): void {
    const pace: DashboardQuota['pace'] = {};
    if (snapshot.status === 'available') {
      for (const window of snapshot.windows) {
        // A context-only Claude statusline update can carry forward the previous quota values.
        const resetAt = Date.parse(window.resetsAt ?? '');
        const snapshotTime = Date.parse(snapshot.observedAt);
        const lastSample = snapshot.provider === 'claude' ? history.filter(sample => sample.kind === window.kind &&
          sample.resetsAt === resetAt && sample.usedPercent === window.usedPercent && sample.observedAt <= snapshotTime).at(-1) : undefined;
        const observedAt = lastSample ? new Date(lastSample.observedAt).toISOString() : snapshot.observedAt;
        const estimate = calculateQuotaPace(window, observedAt, history);
        if (estimate) pace[quotaSeriesKey(window)] = estimate;
      }
    }
    const message = { ...snapshot, pace };
    this.quotas.set(snapshot.provider, message);
    if (this.view) void this.view.webview.postMessage(message);
    if (snapshot.provider !== 'copilot') this.activity.updateContext(snapshot);
    if (snapshot.provider === 'codex' || snapshot.provider === 'antigravity') this.publishContextTitles(snapshot.provider);
  }

  refreshFailed(): void {
    if (this.view) void this.view.webview.postMessage({ type: 'quota-refresh-failed' });
  }

  publishAccountMessage(message: AccountPanelMessage): void {
    if (message.type === 'accounts:busy') this.accountActionBusy = message.busy;
    if (this.view) void this.view.webview.postMessage(message);
  }

  dispose(): void {
    this.titleSettings.dispose();
    this.releaseView();
    this.activity.dispose();
    this.refreshRequested.dispose();
    this.accountActionRequested.dispose();
  }

  private releaseView(): void {
    this.view = undefined;
    for (const listener of this.viewDisposables.splice(0)) listener.dispose();
    this.activity.setVisible(false);
  }

  private loadTitleOptions(): void {
    const config = vscode.workspace.getConfiguration('agentDeck.live');
    this.activity.setTitleOptions(config.get('showChatTitles', true), config.get('maskChatTitleEmails', true));
    this.publishContextTitles();
  }

  private sendSnapshot(): void {
    if (this.view) for (const snapshot of this.quotas.values()) void this.view.webview.postMessage(snapshot);
    if (this.view && this.savedQuotas) void this.view.webview.postMessage(this.savedQuotas);
    this.publishAccountMessage({ type: 'accounts:busy', busy: this.accountActionBusy });
    this.publishContextTitles();
  }

  private publishContextTitles(provider?: 'codex' | 'antigravity'): void {
    if (!provider) {
      this.publishContextTitles('codex');
      this.publishContextTitles('antigravity');
      return;
    }
    const view = this.view;
    const snapshot = this.quotas.get(provider);
    if (!view?.visible || !snapshot || (snapshot.provider !== 'codex' && snapshot.provider !== 'antigravity') ||
        snapshot.status !== 'available' || !snapshot.context) return;
    const candidates = snapshot.context.conversations.map(({ sessionId }) => ({ provider, sessionId }));
    void this.activity.readTitles(candidates).then(matches => {
      if (!matches || this.view !== view || !view.visible || snapshot !== this.quotas.get(provider)) return;
      const entries = candidates.flatMap(candidate => {
        const title = matches.get(titleKey(candidate));
        return title ? [[candidate.sessionId, title]] : [];
      });
      void view.webview.postMessage({ type: 'context-titles', provider, titles: Object.fromEntries(entries) });
    }).catch(() => undefined);
  }
}

function dashboardHtml(source: string, script: string, accounts: string, activity: string, style: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${source}; style-src ${source};">
  <link rel="stylesheet" href="${style}">
  <script src="${accounts}" defer></script>
  <script src="${script}" defer></script>
  <script src="${activity}" defer></script>
  <title>AgentDeck</title>
</head>
<body>
  <nav role="tablist" aria-label="AgentDeck sections">
    <button id="tab-quotas" type="button" role="tab" aria-controls="quotas" aria-selected="true">Quotas</button>
    <button id="tab-live" type="button" role="tab" aria-controls="live" aria-selected="false" tabindex="-1">Live <span id="live-count" class="badge" hidden></span></button>
    <button id="tab-alerts" type="button" role="tab" aria-controls="alerts" aria-selected="false" tabindex="-1">Alerts</button>
    <button id="tab-relay" type="button" role="tab" aria-controls="relay" aria-selected="false" tabindex="-1">Relay</button>
  </nav>
  <main>
    <section id="quotas" role="tabpanel" aria-labelledby="tab-quotas">
      <div id="quota-overview">
        <header><h2>Quota usage</h2><div class="account-toolbar">
          <button id="refresh" type="button">Refresh All</button>
          <button id="open-accounts" class="account-control" type="button" aria-controls="accounts-panel" aria-expanded="false">Accounts</button>
        </div></header>
        <p id="refresh-feedback" class="muted" role="status" hidden></p>
        <h3>Codex</h3>
        <div id="codex-saved-quotas" class="saved-quotas"></div>
        <h4 id="codex-profile-heading" hidden>Local profile</h4>
        <div id="quota-reading">Reading local session logs…</div>
        <h3>Claude Code</h3>
        <div id="claude-saved-quotas" class="saved-quotas"></div>
        <h4 id="claude-profile-heading" hidden>Local profile</h4>
        <div id="claude-quota-reading">Reading local status line data…</div>
        <section id="copilot-quota" aria-labelledby="copilot-heading" hidden>
          <h3 id="copilot-heading">GitHub Copilot</h3>
          <div id="copilot-quota-reading"></div>
        </section>
        <section id="antigravity-quota" aria-labelledby="antigravity-heading" hidden>
          <h3 id="antigravity-heading">Antigravity</h3>
          <div id="antigravity-saved-quotas" class="saved-quotas"></div>
          <h4 id="antigravity-profile-heading" hidden>Local profile</h4>
          <div id="antigravity-quota-reading"></div>
        </section>
        <h3>Cursor</h3>
        <p id="cursor-activity" class="muted">Waiting for Cursor hook activity.</p>
        <h3>Kimi Code</h3>
        <p id="kimi-activity" class="muted">Waiting for Kimi Code hook activity.</p>
      </div>
      <section id="accounts-panel" aria-labelledby="accounts-heading" hidden>
        <header><h2 id="accounts-heading">Accounts</h2><button id="back-to-quotas" class="account-control" type="button">Back to Quotas</button></header>
        <div id="account-providers" class="filters" role="group" aria-label="Account provider">
          <button type="button" data-provider="codex" aria-pressed="true">Codex</button>
          <button type="button" data-provider="claude" aria-pressed="false">Claude Code</button>
          <button type="button" data-provider="antigravity" aria-pressed="false">Antigravity</button>
        </div>
        <div class="account-toolbar">
          <button id="sign-in-codex" class="account-control" type="button">Add via OAuth…</button>
          <button id="sign-in-antigravity" class="account-control" type="button" hidden>Sign In With Another Account…</button>
          <button id="import-current" class="account-control" type="button">Import Current</button>
          <button id="import-legacy" class="account-control" type="button">Import Codex JSON…</button>
          <button id="accounts-refresh" class="account-control" type="button">Refresh All</button>
        </div>
        <p id="accounts-refresh-feedback" class="muted" role="status"></p>
        <h3 id="saved-accounts-heading">Saved accounts</h3>
        <ul id="managed-accounts" class="session-list" aria-labelledby="saved-accounts-heading"></ul>
        <p id="account-details-feedback" class="muted" role="status"></p>
        <form id="auto-switch">
          <fieldset id="auto-switch-fields" disabled>
            <legend>Auto-switch</legend>
            <label><input type="checkbox" name="enabled"> Enable when quota is low</label>
            <label>Weekly quota left (%) <input type="number" name="weeklyRemainingThreshold" min="0" max="100" step="any" required></label>
            <label>5-hour quota left (%) <input type="number" name="fiveHourRemainingThreshold" min="0" max="100" step="any" placeholder="Off"></label>
            <p class="muted">Set a threshold to 0 to ignore that window.</p>
            <label>Lock duration (minutes) <input type="number" name="lockDurationMinutes" min="0" max="9007199254740991" step="1" required></label>
            <label id="codex-token-refresh-control" title="Refresh eligible inactive Codex sign-ins nearing expiry. Use this only when AgentDeck manages those sign-ins.">
              <input type="checkbox" name="codexBackgroundTokenRefresh"> Refresh inactive Codex tokens
            </label>
            <label id="codex-desktop-restart-control" title="After an account change, Auto asks the running desktop app to quit and reopens it after it exits.">Codex desktop restart
              <select name="codexDesktopRestart">
                <option value="off">Off</option>
                <option value="manual" selected>Manual</option>
                <option value="auto">Auto</option>
              </select>
            </label>
            <button type="submit" class="account-control">Save Account Settings</button>
            <button id="account-lock" class="account-control" type="button" disabled>Lock Auto-Switch</button>
          </fieldset>
          <p id="account-lock-status" class="muted" role="status"></p>
          <p id="auto-switch-feedback" class="muted" role="status"></p>
        </form>
        <div id="account-backup-controls">
          <h3>Backups</h3>
          <button id="backup-current" class="account-control" type="button">Back Up Current</button>
          <div class="account-restore">
            <label for="account-backups">Saved backup</label>
            <select id="account-backups" disabled><option value="">No backups</option></select>
            <button id="restore-backup" class="account-control" type="button" disabled>Restore</button>
          </div>
        </div>
      </section>
    </section>
    <section id="live" role="tabpanel" aria-labelledby="tab-live" hidden>
      <header><h2>Sessions</h2><button type="button" id="title-settings">Chat title settings</button></header>
      <div class="filters" id="live-filter" role="group" aria-label="Filter sessions by provider">
        <button type="button" data-provider="all" aria-pressed="true">All</button>
        <button type="button" data-provider="codex" aria-pressed="false">Codex</button>
        <button type="button" data-provider="claude" aria-pressed="false">Claude Code</button>
        <button type="button" data-provider="antigravity" aria-pressed="false">Antigravity</button>
        <button type="button" data-provider="copilot" aria-pressed="false">Copilot</button>
        <button type="button" data-provider="cursor" aria-pressed="false">Cursor</button>
        <button type="button" data-provider="kimi" aria-pressed="false">Kimi Code</button>
        <button type="button" data-provider="shell" aria-pressed="false">Shell</button>
      </div>
      <div id="live-sessions">Reading local events…</div>
      <p id="live-feedback" class="muted" role="status" hidden></p>
    </section>
    <section id="alerts" role="tabpanel" aria-labelledby="tab-alerts" hidden>
      <h2>Notifications</h2>
      <form id="alert-settings">
        <label><input type="checkbox" name="desktopEnabled"> Desktop alerts</label>
        <label><input type="checkbox" name="muted"> Mute</label>
        <label><input type="checkbox" name="sound"> Sound</label>
        <label><input type="checkbox" name="suppressWhenEditorFocused"> Suppress popups while VS Code is focused</label>
        <label>Minimum turn duration (seconds) <input type="number" name="minimumDurationSeconds" min="0" max="3600" step="1" required></label>
        <fieldset>
          <legend>Alert categories</legend>
          <label><input type="checkbox" name="completion"> Completion</label>
          <label><input type="checkbox" name="input"> Input</label>
          <label><input type="checkbox" name="failure"> Failure</label>
          <label><input type="checkbox" name="quotaReset"> 5-hour and weekly quota resets</label>
          <label><input type="checkbox" name="lowQuota"> Low quota</label>
          <label><input type="checkbox" name="autoSwitch"> Automatic account switches</label>
        </fieldset>
        <button id="save-alerts" type="submit" disabled>Save alert settings</button>
        <p id="alert-feedback" class="muted" role="status"></p>
      </form>
      <header class="history-heading"><h2>History</h2>
        <select id="alert-filter" aria-label="Filter alert history"><option value="all">All categories</option><option value="input">Input</option><option value="completion">Completion</option><option value="failure">Failure</option><option value="quotaReset">Quota resets</option><option value="lowQuota">Low quota</option><option value="autoSwitch">Automatic account switches</option></select>
      </header>
      <div id="alert-history">Reading alert history…</div>
    </section>
    <section id="relay" role="tabpanel" aria-labelledby="tab-relay" hidden><p>Relay job tracking is planned.</p></section>
  </main>
</body>
</html>`;
}
