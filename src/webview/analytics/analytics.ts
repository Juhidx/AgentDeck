import { AnalyticsExplorer, type ExplorerVsCodeApi } from './explorer.js';

declare function acquireVsCodeApi(): ExplorerVsCodeApi;

if (typeof acquireVsCodeApi === 'function') {
  new AnalyticsExplorer(acquireVsCodeApi());
}
