import { DEFAULT_PROVIDER_ORDER, isProvider, PROVIDER_CATALOG, type Provider } from '../../shared/providers.js';
import type { ProviderAnalyticsSnapshot } from '../../shared/analytics.js';
import type { AnalyticsExtensionToWebview, AnalyticsWebviewToExtension } from '../../shared/rpc.js';
import { element } from '../dom.js';

declare function acquireVsCodeApi(): {
  postMessage(message: AnalyticsWebviewToExtension): void;
  setState(state: { provider: Provider }): void;
};

class AnalyticsExplorer {
  private readonly provider = element('provider', HTMLSelectElement);
  private readonly refresh = element('refresh', HTMLButtonElement);
  private readonly cancel = element('cancel', HTMLButtonElement);
  private readonly status = element('status', HTMLElement);
  private readonly summary = element('summary', HTMLElement);
  private readonly snapshots = new Map<Provider, ProviderAnalyticsSnapshot>();
  private readonly number = new Intl.NumberFormat();
  private activeProvider: Provider = 'codex';

  constructor(private readonly vscode: ReturnType<typeof acquireVsCodeApi>) {
    for (const id of DEFAULT_PROVIDER_ORDER) {
      const option = document.createElement('option');
      option.value = id;
      option.textContent = PROVIDER_CATALOG[id].name;
      this.provider.append(option);
    }
    this.provider.addEventListener('change', () => {
      const provider = this.provider.value;
      if (isProvider(provider)) this.vscode.postMessage({ type: 'analytics:selectProvider', provider });
    });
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
        if (message.activeProvider !== 'compare') this.selectProvider(message.activeProvider);
        this.provider.disabled = false;
        this.refresh.disabled = false;
        this.cancel.disabled = false;
        return;
      case 'analytics:navigate':
        if (message.provider && message.provider !== 'compare') this.selectProvider(message.provider);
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

  private selectProvider(provider: Provider): void {
    this.activeProvider = provider;
    this.provider.value = provider;
    this.vscode.setState({ provider });
    this.renderSummary();
  }

  private renderSummary(): void {
    const snapshot = this.snapshots.get(this.activeProvider);
    this.status.textContent = snapshot ? 'Local usage' : 'Loading local usage…';
    const sessions = snapshot?.activity?.sessions ?? snapshot?.sessionRows?.length;
    this.summary.textContent = sessions === undefined ? '' : `${this.number.format(sessions)} observed sessions`;
  }
}

new AnalyticsExplorer(acquireVsCodeApi());
