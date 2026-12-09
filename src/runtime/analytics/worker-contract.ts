import type { IndexingProgress } from '../../shared/analytics';
import type { CodexUsageRecord, CodexUsageState } from './codex-usage';
import type { AnalyticsFileCheckpoint } from './index-schema';

export interface AnalyticsScanFile {
  relativePath: string;
  handle: string;
}

export type ScanCursor = Pick<AnalyticsFileCheckpoint, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'byteOffset'> & {
  discardingLine?: true;
};

export interface AnalyticsScanRequest {
  root: string;
  files: readonly AnalyticsScanFile[];
  previous: Readonly<Record<string, ScanCursor>>;
  codex?: { previous: Readonly<Record<string, CodexUsageState>> };
  maxBytes?: number;
}

export interface AnalyticsScannedFile {
  cursor: ScanCursor;
  completeLines: number;
  reset: boolean;
  codex?: { state: CodexUsageState; usage: readonly CodexUsageRecord[] };
}

export interface AnalyticsScanResult {
  files: Readonly<Record<string, AnalyticsScannedFile>>;
  bytesRead: number;
  budgetExhausted: boolean;
}

export type AnalyticsWorkerMessage =
  | { type: 'progress'; progress: IndexingProgress }
  | { type: 'result'; result: AnalyticsScanResult }
  | { type: 'failed' };
