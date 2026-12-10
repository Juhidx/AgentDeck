import { DEFAULT_PROVIDER_ORDER, isProvider, PROVIDER_CATALOG, type Provider } from '../../shared/providers.js';
import { multiAccountProviders, type AccountSummary, type MultiAccountProvider } from '../../shared/accounts.js';
import type { ProviderAnalyticsSnapshot } from '../../shared/analytics.js';
import type { AnalyticsExtensionToWebview, AnalyticsWebviewToExtension } from '../../shared/rpc.js';
import { element } from '../dom.js';
import { keyed, patch } from '../patch.js';

declare function acquireVsCodeApi(): {
  postMessage(message: AnalyticsWebviewToExtension): void;
  setState(state: { provider: Provider; accountId: string }): void;
};

class AnalyticsExplorer {
  private readonly providers = element('providers', HTMLElement);
  private readonly panel = element('provider-panel', HTMLElement);
  private readonly accountStrip = element('accounts', HTMLElement);
  private readonly accountScope = element('account-scope', HTMLElement);
  private readonly providerTabs = new Map<Provider, HTMLButtonElement>();
  private readonly refresh = element('refresh', HTMLButtonElement);
  private readonly cancel = element('cancel', HTMLButtonElement);
  private readonly status = element('status', HTMLElement);
  private readonly summary = element('summary', HTMLElement);
  private readonly snapshots = new Map<Provider, ProviderAnalyticsSnapshot>();
  private readonly number = new Intl.NumberFormat();
  private activeProvider: Provider = 'codex';
  private activeAccountId = 'all';
  private accounts: Record<MultiAccountProvider, AccountSummary[]> = { codex: [], claude: [], antigravity: [] };

  constructor(private readonly vscode: ReturnType<typeof acquireVsCodeApi>) {
    for (const id of DEFAULT_PROVIDER_ORDER) {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.id = `provider-${id}`;
      tab.textContent = PROVIDER_CATALOG[id].name;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', this.panel.id);
      tab.tabIndex = -1;
      tab.disabled = true;
      tab.onclick = () => this.vscode.postMessage({ type: 'analytics:selectProvider', provider: id });
      tab.onkeydown = event => this.moveProviderFocus(event, id);
      this.providers.append(tab);
      this.providerTabs.set(id, tab);
    }
    this.refresh.addEventListener('click', () => this.vscode.postMessage({ type: 'analytics:refresh' }));
    this.cancel.addEventListener('click', () => this.vscode.postMessage({ type: 'analytics:cancelIndexing' }));
    window.addEventListener('message', (event: MessageEvent<AnalyticsExtensionToWebview>) => this.receive(event.data));
    this.vscode.postMessage({ type: 'analytics:ready' });
  }

  private receive(message: AnalyticsExtensionToWebview): void {
    switch (message.type) {
      case 'analytics:init':
        this.snapshots.clear();
        for (const provider of DEFAULT_PROVIDER_ORDER) {
          const snapshot = message.snapshots[provider];
          if (snapshot) this.snapshots.set(provider, snapshot);
        }
        this.accounts = message.accountsByProvider;
        for (const tab of this.providerTabs.values()) tab.disabled = false;
        if (message.activeProvider !== 'compare') this.navigate(message.activeProvider, message.activeAccountId);
        this.renderSummary();
        this.refresh.disabled = false;
        this.cancel.disabled = false;
        return;
      case 'analytics:navigate':
        if (isProvider(message.provider)) this.navigate(message.provider, message.accountId ?? 'all');
        return;
      case 'analytics:accounts':
        this.accounts[message.provider] = message.accounts;
        if (message.provider === this.activeProvider) this.navigate(message.provider, message.activeAccountId);
        return;
      case 'analytics:snapshot':
        this.snapshots.set(message.provider, message.snapshot);
        if (message.provider === this.activeProvider) this.renderSummary();
        return;
      case 'analytics:progress':
        if (message.provider === this.activeProvider && message.progress.state === 'indexing') {
          this.status.textContent =
            `Indexing ${this.number.format(message.progress.filesCompleted)} of ${this.number.format(message.progress.filesTotal)} files…`;
        }
        return;
      case 'analytics:feedback':
        this.status.textContent = message.message;
        return;
      case 'analytics:preferences':
        if (!message.preferences.autoRefreshExplorer && !this.snapshots.has(this.activeProvider)) {
          this.status.textContent = 'Select Refresh to index local usage.';
        }
        return;
      case 'analytics:compare':
      case 'analytics:exportPreview':
      case 'analytics:advicePreview':
      case 'analytics:adviceResult':
      case 'analytics:inventory':
        return;
    }
  }

  private moveProviderFocus(event: KeyboardEvent, provider: Provider): void {
    const index = DEFAULT_PROVIDER_ORDER.indexOf(provider);
    const count = DEFAULT_PROVIDER_ORDER.length;
    const navigation: Record<string, number> = {
      ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1,
    };
    const next = Object.hasOwn(navigation, event.key) ? DEFAULT_PROVIDER_ORDER[navigation[event.key] ?? index] : undefined;
    if (!next) return;
    event.preventDefault();
    const tab = this.providerTabs.get(next);
    tab?.focus();
    tab?.click();
  }

  private navigate(provider: Provider, accountId: string): void {
    const changed = this.activeProvider !== provider;
    this.activeProvider = provider;
    this.activeAccountId = accountId;
    for (const [id, tab] of this.providerTabs) {
      tab.setAttribute('aria-selected', String(id === provider));
      tab.tabIndex = id === provider ? 0 : -1;
      if (id === provider) this.panel.setAttribute('aria-labelledby', tab.id);
    }
    this.vscode.setState({ provider, accountId });
    this.renderAccounts();
    if (changed || !this.summary.textContent) this.renderSummary();
  }

  private renderAccounts(): void {
    const provider = multiAccountProviders.find(candidate => candidate === this.activeProvider);
    const accounts = provider ? this.accounts[provider] : [];
    const entries = [{ accountId: 'all', label: 'All accounts' }, ...accounts];
    const show = accounts.length > 1 || (accounts.length === 1 && this.activeAccountId !== 'all');
    const fallbackFocus = () => this.providerTabs.get(this.activeProvider);
    if (!show && this.accountStrip.contains(document.activeElement)) fallbackFocus()?.focus();
    patch(this.accountStrip, show ? entries.map(({ accountId, label }) => {
      const button = keyed(document.createElement('button'), accountId);
      button.dataset.focusId = accountId;
      button.type = 'button';
      button.textContent = label;
      button.setAttribute('aria-pressed', String(accountId === this.activeAccountId));
      button.onclick = () => {
        if (provider) this.vscode.postMessage({ type: 'analytics:selectAccount', provider, accountId });
      };
      return button;
    }) : [], fallbackFocus);
    this.accountStrip.hidden = !show;
    this.accountScope.hidden = this.activeAccountId === 'all';
    this.accountScope.textContent = 'Usage totals cover all sessions recorded in this provider’s local logs.';
  }

  private renderSummary(): void {
    const snapshot = this.snapshots.get(this.activeProvider);
    this.status.textContent = snapshot ? 'Local usage' : 'Loading local usage…';
    const sessions = snapshot?.activity?.sessions ?? snapshot?.sessionRows?.length;
    this.summary.textContent = sessions === undefined ? '' : `${this.number.format(sessions)} observed sessions`;
  }
}

new AnalyticsExplorer(acquireVsCodeApi());
