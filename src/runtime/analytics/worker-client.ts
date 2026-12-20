import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { IndexingProgress } from '../../shared/analytics';
import { RuntimeError } from '../files';
import { runtimeDistributionDirectory } from '../paths';
import { resolveCanonicalScanRoot, resolveScanSourcePath, tryValidateScanRequest } from './scan-validation';
import type {
  AnalyticsScanFile,
  AnalyticsScanRequest,
  AnalyticsScanResult,
  AnalyticsScannedFile,
  AnalyticsWorkerMessage,
  ScanCursor,
} from './worker-contract';

const warmCheckConcurrency = 8;
const defaultIdleTimeoutMs = 20_000;

function sanitizedWorkerEnv(): Record<string, string> {
  // Pass only minimal executable-lookup variables so the read-only worker can
  // invoke `git rev-list` for local-only repos without inheriting credentials.
  const env: Record<string, string> = {};
  const keys = process.platform === 'win32'
    ? ['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'ComSpec']
    : ['PATH'];
  for (const key of keys) {
    const value = process.env[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  return env;
}

interface WarmPartition {
  unchanged: Record<string, AnalyticsScannedFile>;
  unchangedCount: number;
  dirtyFiles: AnalyticsScanFile[];
}

function isWarmEligible(file: AnalyticsScanFile, request: AnalyticsScanRequest): boolean {
  if (request.codex?.proofTargets?.[file.handle]) return false;
  const prev = request.previous[file.handle];
  if (!prev || prev.discardingLine || prev.byteOffset !== prev.size) return false;
  if (file.relativePath.endsWith('.jsonl.zst')) return !prev.content;
  if ((request.codex?.verifyCopies || prev.content) && !prev.content?.digest) return false;
  return true;
}

function buildDirtyRequest(request: AnalyticsScanRequest, dirtyFiles: readonly AnalyticsScanFile[]): AnalyticsScanRequest {
  const dirtyHandles = new Set(dirtyFiles.map(file => file.handle));
  const previous: Record<string, ScanCursor> = {};
  for (const handle of dirtyHandles) {
    const cursor = request.previous[handle];
    if (cursor) previous[handle] = cursor;
  }
  const codex = request.codex
    ? {
        ...request.codex,
        previous: Object.fromEntries(
          Object.entries(request.codex.previous).filter(([handle]) => dirtyHandles.has(handle)),
        ),
        ...(request.codex.proofTargets && {
          proofTargets: Object.fromEntries(
            Object.entries(request.codex.proofTargets).filter(([handle]) => dirtyHandles.has(handle)),
          ),
        }),
      }
    : undefined;
  return {
    root: request.root,
    files: dirtyFiles,
    previous,
    ...(request.maxBytes !== undefined && { maxBytes: request.maxBytes }),
    ...(codex && { codex }),
    ...(request.claude && { claude: request.claude }),
    ...(request.antigravity !== undefined && { antigravity: request.antigravity }),
  };
}

export class AnalyticsWorkerClient {
  private idleWorker: Worker | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private nextScanId = 0;
  private spawns = 0;
  private disposed = false;

  constructor(
    private readonly entry = join(runtimeDistributionDirectory, 'analytics', 'worker.js'),
    private readonly customCreateWorker?: (entry: string, request: AnalyticsScanRequest) => Worker,
    private readonly idleTimeoutMs = defaultIdleTimeoutMs,
  ) {}

  get workerSpawns(): number {
    return this.spawns;
  }

  dispose(): void {
    this.disposed = true;
    void this.evictIdleWorker();
  }

  async scan(request: AnalyticsScanRequest, signal?: AbortSignal,
    onProgress?: (progress: IndexingProgress) => void): Promise<AnalyticsScanResult> {
    signal?.throwIfAborted();
    const partition = await this.partitionWarmScan(request, signal);
    if (partition && partition.dirtyFiles.length === 0) {
      signal?.throwIfAborted();
      onProgress?.({ state: 'complete', filesCompleted: request.files.length, filesTotal: request.files.length, bytesRead: 0 });
      return { files: partition.unchanged, bytesRead: 0, budgetExhausted: false };
    }
    const dispatchRequest = partition && partition.unchangedCount > 0
      ? buildDirtyRequest(request, partition.dirtyFiles)
      : request;
    const unchangedCount = partition?.unchangedCount ?? 0;
    const dispatchProgress = onProgress && unchangedCount > 0
      ? (progress: IndexingProgress) => onProgress({
          ...progress,
          filesCompleted: unchangedCount + progress.filesCompleted,
          filesTotal: unchangedCount + progress.filesTotal,
        })
      : onProgress;
    const workerResult = this.customCreateWorker
      ? await this.scanOneShot(this.customCreateWorker(this.entry, dispatchRequest), signal, dispatchProgress)
      : await this.scanPooled(dispatchRequest, signal, dispatchProgress);
    if (!partition || unchangedCount === 0) return workerResult;
    return {
      ...workerResult,
      files: { ...partition.unchanged, ...workerResult.files },
    };
  }

  private async scanOneShot(
    worker: Worker,
    signal?: AbortSignal,
    onProgress?: (progress: IndexingProgress) => void,
  ): Promise<AnalyticsScanResult> {
    this.spawns++;
    let abort: (() => void) | undefined;
    let cancelTimer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<AnalyticsScanResult>((resolve, reject) => {
        let settled = false;
        const rejectScan = (error: Error) => {
          if (settled) return;
          settled = true;
          reject(error);
        };
        const fail = (message: string) => {
          const reason: unknown = signal?.aborted ? signal.reason : undefined;
          rejectScan(reason instanceof Error ? reason : new RuntimeError(message));
        };
        worker.once('error', () => fail('The analytics indexing worker failed.'));
        worker.once('exit', () => fail('The analytics indexing worker exited without a result.'));
        worker.on('message', (message: AnalyticsWorkerMessage) => {
          if (settled) return;
          if (signal?.aborted) {
            if (message.type !== 'progress') fail('The analytics indexing pass was cancelled.');
            return;
          }
          if (message.type === 'result') {
            settled = true;
            resolve(message.result);
          } else if (message.type === 'failed') {
            fail('The analytics indexing pass failed.');
          } else {
            try {
              onProgress?.(message.progress);
            } catch (error) {
              rejectScan(error instanceof Error ? error : new RuntimeError('Analytics progress handling failed.'));
            }
          }
        });
        abort = () => {
          if (settled) return;
          worker.postMessage('cancel');
          cancelTimer ??= setTimeout(() => fail('The analytics indexing pass was cancelled.'), 250);
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      });
    } finally {
      clearTimeout(cancelTimer);
      if (abort) signal?.removeEventListener('abort', abort);
      // The worker is read-only. Terminating it cannot interrupt a checkpoint publication.
      await worker.terminate();
    }
  }

  private async scanPooled(
    request: AnalyticsScanRequest,
    signal?: AbortSignal,
    onProgress?: (progress: IndexingProgress) => void,
  ): Promise<AnalyticsScanResult> {
    const worker = this.acquirePooledWorker();
    const scanId = ++this.nextScanId;
    let abort: (() => void) | undefined;
    let cancelTimer: NodeJS.Timeout | undefined;
    let healthy = false;
    let onError: (() => void) | undefined;
    let onExit: (() => void) | undefined;
    let onMessage: ((message: AnalyticsWorkerMessage) => void) | undefined;
    try {
      return await new Promise<AnalyticsScanResult>((resolve, reject) => {
        let settled = false;
        const rejectScan = (error: Error) => {
          if (settled) return;
          settled = true;
          reject(error);
        };
        const fail = (message: string) => {
          const reason: unknown = signal?.aborted ? signal.reason : undefined;
          rejectScan(reason instanceof Error ? reason : new RuntimeError(message));
        };
        onError = () => fail('The analytics indexing worker failed.');
        onExit = () => fail('The analytics indexing worker exited without a result.');
        onMessage = (message: AnalyticsWorkerMessage) => {
          if (settled || (message.id !== undefined && message.id !== scanId)) return;
          if (signal?.aborted) {
            if (message.type !== 'progress') fail('The analytics indexing pass was cancelled.');
            return;
          }
          if (message.type === 'result') {
            settled = true;
            healthy = true;
            resolve(message.result);
          } else if (message.type === 'failed') {
            fail('The analytics indexing pass failed.');
          } else {
            try {
              onProgress?.(message.progress);
            } catch (error) {
              rejectScan(error instanceof Error ? error : new RuntimeError('Analytics progress handling failed.'));
            }
          }
        };
        worker.once('error', onError);
        worker.once('exit', onExit);
        worker.on('message', onMessage);
        abort = () => {
          if (settled) return;
          worker.postMessage({ type: 'cancel', id: scanId });
          cancelTimer ??= setTimeout(() => fail('The analytics indexing pass was cancelled.'), 250);
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) {
          abort();
          return;
        }
        worker.postMessage({ type: 'scan', id: scanId, request });
      });
    } finally {
      clearTimeout(cancelTimer);
      if (abort) signal?.removeEventListener('abort', abort);
      if (onError) worker.off('error', onError);
      if (onExit) worker.off('exit', onExit);
      if (onMessage) worker.off('message', onMessage);
      if (healthy && !this.disposed && !this.idleWorker && this.idleTimeoutMs > 0) {
        this.parkIdleWorker(worker);
      } else {
        // The worker is read-only. Terminating it cannot interrupt a checkpoint publication.
        await worker.terminate();
      }
    }
  }

  private acquirePooledWorker(): Worker {
    if (this.idleWorker) {
      const worker = this.idleWorker;
      this.idleWorker = undefined;
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
      worker.removeAllListeners('error');
      worker.removeAllListeners('exit');
      worker.ref();
      return worker;
    }
    this.spawns++;
    return new Worker(this.entry, { workerData: { pooled: true }, env: sanitizedWorkerEnv(), execArgv: [] });
  }

  private parkIdleWorker(worker: Worker): void {
    this.idleWorker = worker;
    const discard = () => {
      if (this.idleWorker !== worker) return;
      this.idleWorker = undefined;
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    };
    worker.once('error', discard);
    worker.once('exit', discard);
    worker.unref();
    this.idleTimer = setTimeout(() => { void this.evictIdleWorker(); }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private async evictIdleWorker(): Promise<void> {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const worker = this.idleWorker;
    this.idleWorker = undefined;
    if (!worker) return;
    worker.removeAllListeners('error');
    worker.removeAllListeners('exit');
    await worker.terminate().catch(() => undefined);
  }

  private async partitionWarmScan(
    request: AnalyticsScanRequest,
    signal?: AbortSignal,
  ): Promise<WarmPartition | undefined> {
    if (!request.files.length) return undefined;
    const validated = tryValidateScanRequest(request);
    if (!validated) return undefined;
    let hasEligible = false;
    for (const file of request.files) {
      if (!resolveScanSourcePath(request.root, file.relativePath, validated.allowZst)) return undefined;
      if (!hasEligible && isWarmEligible(file, request)) hasEligible = true;
    }
    if (!hasEligible) return undefined;

    let canonicalRoot: string;
    try {
      canonicalRoot = await resolveCanonicalScanRoot(request.root);
    } catch {
      return undefined;
    }

    const unchanged: Record<string, AnalyticsScannedFile> = {};
    let unchangedCount = 0;
    const isDirty = new Array<boolean>(request.files.length).fill(false);
    const eligibleIndices: number[] = [];
    for (let index = 0; index < request.files.length; index++) {
      const file = request.files[index]!;
      if (isWarmEligible(file, request)) eligibleIndices.push(index);
      else isDirty[index] = true;
    }

    const dirRealpathCache = new Map<string, Promise<string | undefined>>();
    const canonicalParent = (parentDir: string): Promise<string | undefined> => {
      let pending = dirRealpathCache.get(parentDir);
      if (!pending) {
        pending = realpath(parentDir).catch(() => undefined);
        dirRealpathCache.set(parentDir, pending);
      }
      return pending;
    };

    let next = 0;
    await Promise.all(Array.from({ length: Math.min(warmCheckConcurrency, eligibleIndices.length) }, async () => {
      while (next < eligibleIndices.length) {
        signal?.throwIfAborted();
        const index = eligibleIndices[next++]!;
        const file = request.files[index]!;
        const prev = request.previous[file.handle];
        const fullPath = resolveScanSourcePath(canonicalRoot, file.relativePath, validated.allowZst);
        if (!prev || !fullPath) {
          isDirty[index] = true;
          continue;
        }
        try {
          const info = await lstat(fullPath);
          const parentDir = dirname(fullPath);
          const resolvedParent = await canonicalParent(parentDir);
          if (!info.isFile() || !resolvedParent || relative(parentDir, resolvedParent) !== '' ||
              info.dev !== prev.dev || info.ino !== prev.ino || info.size !== prev.size || info.mtimeMs !== prev.mtimeMs) {
            isDirty[index] = true;
            continue;
          }
          unchanged[file.handle] = {
            cursor: prev,
            completeLines: 0,
            reset: false,
            ...(request.codex && { codex: { state: request.codex.previous[file.handle] ?? {}, records: [] } }),
            ...(request.claude && { claude: { records: [], projects: {}, ...(request.claude.analyzeContent && { inputs: [] }) } }),
            ...(request.antigravity && { antigravity: [] }),
          };
          unchangedCount++;
        } catch {
          isDirty[index] = true;
        }
      }
    }));

    const dirtyFiles: AnalyticsScanFile[] = [];
    for (let index = 0; index < request.files.length; index++) {
      if (isDirty[index]) dirtyFiles.push(request.files[index]!);
    }
    return { unchanged, unchangedCount, dirtyFiles };
  }
}
