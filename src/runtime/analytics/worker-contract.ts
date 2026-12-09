import type { IndexingProgress } from '../../shared/analytics';
import type { AnalyticsFileCheckpoint } from './index-schema';

export interface AnalyticsScanFile {
  relativePath: string;
  handle: string;
}

export type ScanCursor = Pick<AnalyticsFileCheckpoint, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'byteOffset'>;

export interface AnalyticsScanRequest {
  root: string;
  files: readonly AnalyticsScanFile[];
  previous: Readonly<Record<string, ScanCursor>>;
  maxBytes?: number;
}

export interface AnalyticsScannedFile {
  cursor: ScanCursor;
  completeLines: number;
  reset: boolean;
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
