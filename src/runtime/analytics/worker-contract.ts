import type { AntigravityIndexedStep, ClaudeIndexedInput, ClaudeIndexedUsage, ClaudeProjectAttribution,
  CodexAnalyticsResume, IndexingProgress } from '../../shared/analytics';
import type { CodexAnalyticsRecord } from './codex-usage';
import type { AnalyticsFileCheckpoint } from './index-schema';

export interface AnalyticsScanFile {
  relativePath: string;
  handle: string;
}

export type ScanCursor = Pick<AnalyticsFileCheckpoint, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'byteOffset' | 'discardingLine' | 'content' | 'claudeTurn'>;

export function sameScanCursor(left: ScanCursor, right: ScanCursor): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs &&
    left.byteOffset === right.byteOffset && left.discardingLine === right.discardingLine;
}

export interface AnalyticsScanRequest {
  root: string;
  files: readonly AnalyticsScanFile[];
  previous: Readonly<Record<string, ScanCursor>>;
  codex?: {
    previous: Readonly<Record<string, CodexAnalyticsResume>>;
    sessionNamespace?: string;
    projectNamespace?: string;
    verifyCopies?: true;
    proofTargets?: Readonly<Record<string, readonly number[]>>;
  };
  claude?: { identityNamespace: string; analyzeContent?: true; trackTurns?: true };
  antigravity?: true;
  maxBytes?: number;
}

export interface AnalyticsScannedFile {
  cursor: ScanCursor;
  completeLines: number;
  reset: boolean;
  codex?: { state: CodexAnalyticsResume; records: readonly CodexAnalyticsRecord[]; proofs?: Record<string, string> };
  antigravity?: readonly AntigravityIndexedStep[];
  claude?: {
    records: readonly ClaudeIndexedUsage[];
    turn?: AnalyticsFileCheckpoint['claudeTurn'];
    projects: Readonly<Record<string, ClaudeProjectAttribution>>;
    inputs?: readonly ClaudeIndexedInput[];
  };
}

export interface AnalyticsScanResult {
  files: Readonly<Record<string, AnalyticsScannedFile>>;
  bytesRead: number;
  budgetExhausted: boolean;
  zstdUnsupported?: true;
}

export type AnalyticsWorkerCommand =
  | { type: 'scan'; id: number; request: AnalyticsScanRequest }
  | { type: 'cancel'; id: number };

export type AnalyticsWorkerMessage =
  | { type: 'progress'; id?: number; progress: IndexingProgress }
  | { type: 'result'; id?: number; result: AnalyticsScanResult }
  | { type: 'failed'; id?: number };
