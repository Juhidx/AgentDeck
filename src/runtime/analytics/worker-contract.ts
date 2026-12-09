import type { ClaudeIndexedInput, ClaudeIndexedUsage, ClaudeProjectAttribution, CodexAnalyticsResume, IndexingProgress } from '../../shared/analytics';
import type { CodexAnalyticsRecord } from './codex-usage';
import type { AnalyticsFileCheckpoint } from './index-schema';

export interface AnalyticsScanFile {
  relativePath: string;
  handle: string;
}

export type ScanCursor = Pick<AnalyticsFileCheckpoint, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'byteOffset' | 'discardingLine' | 'content'>;

export interface AnalyticsScanRequest {
  root: string;
  files: readonly AnalyticsScanFile[];
  previous: Readonly<Record<string, ScanCursor>>;
  codex?: {
    previous: Readonly<Record<string, CodexAnalyticsResume>>;
    sessionNamespace?: string;
    verifyCopies?: true;
    proofTargets?: Readonly<Record<string, readonly number[]>>;
  };
  claude?: { identityNamespace: string; analyzeContent?: true };
  maxBytes?: number;
}

export interface AnalyticsScannedFile {
  cursor: ScanCursor;
  completeLines: number;
  reset: boolean;
  codex?: { state: CodexAnalyticsResume; records: readonly CodexAnalyticsRecord[]; proofs?: Record<string, string> };
  claude?: {
    records: readonly ClaudeIndexedUsage[];
    projects: Readonly<Record<string, ClaudeProjectAttribution>>;
    inputs?: readonly ClaudeIndexedInput[];
  };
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
