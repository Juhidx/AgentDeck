import { AnalyticsExplorer, type ExplorerVsCodeApi } from './explorer.js';

declare function acquireVsCodeApi(): ExplorerVsCodeApi;

if (typeof acquireVsCodeApi === 'function') {
  const explorer = new AnalyticsExplorer(acquireVsCodeApi());
  window.addEventListener('pagehide', event => {
    if (!event.persisted) explorer.dispose();
  });
}
