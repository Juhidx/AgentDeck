import type { AdviceFeedbackSummary } from '../../shared/analytics-insights.js';
import type { CrossProviderProjectSnapshot, ReconciliationPreview } from '../../shared/analytics-portable.js';
import type { AdviceRecommendation, LocalDataInventoryEntry } from '../../shared/analytics.js';
import type { Provider } from '../../shared/providers.js';

export interface AdvicePreviewState {
  provider: Provider;
  sealId: string;
  endpoint: string;
  bodyJson: string;
  sha256: string;
  metricCount: number;
  includesPromptSamples: boolean;
}

export interface AdviceResultState {
  sealId: string;
  status: 'ok' | 'error' | 'invalidated';
  recommendations?: readonly AdviceRecommendation[];
  error?: string;
}

export interface ExportPreviewState {
  previewId: string;
  format: 'svg-heatmap' | 'svg-amount' | 'svg-card' | 'markdown' | 'csv' | 'json';
  content: string;
  dataRevision: number;
  pricingRevision: number;
}

/**
 * Shared read/write state store for Analytics Explorer sub-views so RPC updates
 * do not need to be forwarded through AnalyticsViewRegistry setter chains.
 */
export class AnalyticsViewStore {
  sessionMetadata: Record<string, import('../../shared/analytics.js').SessionDisplayMetadata> = {};
  inventory: readonly LocalDataInventoryEntry[] | undefined;
  adviceHasApiKey = false;
  adviceFeedback: AdviceFeedbackSummary = { entries: [], appliedCount: 0, helpfulCount: 0, snoozedIds: [] };
  advicePreview: AdvicePreviewState | undefined;
  adviceResult: AdviceResultState | undefined;
  exportRequestId = 0;
  exportPreview: ExportPreviewState | undefined;
  importPreview: ReconciliationPreview | undefined;
  projectsLoaded = false;
  crossProjects: readonly CrossProviderProjectSnapshot[] = [];
  milestoneEarnedDates: Readonly<Record<string, string>> = {};

  setInventory(entries: readonly LocalDataInventoryEntry[]): void {
    this.inventory = entries;
  }

  setAdviceState(hasApiKey: boolean, feedback: AdviceFeedbackSummary): void {
    this.adviceHasApiKey = hasApiKey;
    this.adviceFeedback = feedback;
  }

  setAdvicePreview(preview: AdvicePreviewState): void {
    this.advicePreview = preview;
    this.adviceResult = undefined;
  }

  clearAdvicePreview(): void {
    this.advicePreview = undefined;
  }

  setAdviceResult(result: AdviceResultState): void {
    this.adviceResult = result;
    if (result.status !== 'ok' || this.advicePreview?.sealId === result.sealId) {
      this.advicePreview = undefined;
    }
  }

  setExportPreview(preview: ExportPreviewState): void {
    this.exportPreview = preview;
  }

  clearExportPreview(): void {
    this.exportRequestId++;
    this.exportPreview = undefined;
  }

  setImportPreview(preview: ReconciliationPreview): void {
    this.importPreview = preview;
  }

  clearImportPreview(): void {
    this.importPreview = undefined;
  }

  setCrossProjects(projects: readonly CrossProviderProjectSnapshot[]): void {
    this.projectsLoaded = true;
    this.crossProjects = projects;
  }

  setMilestoneEarnedDates(earnedDates: Readonly<Record<string, string>>): void {
    this.milestoneEarnedDates = earnedDates;
  }

  resetProviderScope(): void {
    this.sessionMetadata = {};
    this.advicePreview = undefined;
    this.adviceResult = undefined;
    this.clearExportPreview();
    this.importPreview = undefined;
  }
}
