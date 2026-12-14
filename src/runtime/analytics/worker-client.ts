import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { IndexingProgress } from '../../shared/analytics';
import { RuntimeError } from '../files';
import { runtimeDistributionDirectory } from '../paths';
import type { AnalyticsScanRequest, AnalyticsScanResult, AnalyticsScannedFile, AnalyticsWorkerMessage } from './worker-contract';

const warmCheckConcurrency = 8;
const defaultBudget = 32 * 1024 * 1024;
const maxBudget = 256 * 1024 * 1024;
const maxFiles = 16_384;
const handlePattern = /^[a-f0-9]{64}$/;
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

function safeWarmSourcePath(root: string, value: string, allowZst: boolean): string | undefined {
  const parts = value.split(/[\\/]/);
  const validExt = value.endsWith('.jsonl') || (allowZst && value.endsWith('.jsonl.zst'));
  if (!validExt || isAbsolute(value) || parts.some(part => !part || part === '.' || part === '..' || /[:\0]/.test(part))) {
    return undefined;
  }
  return join(root, ...parts);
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
    const warm = await this.tryWarmUnchangedScan(request, signal, onProgress);
    if (warm) return warm;
    if (this.customCreateWorker) {
      return this.scanOneShot(this.customCreateWorker(this.entry, request), signal, onProgress);
    }
    return this.scanPooled(request, signal, onProgress);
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

  private async tryWarmUnchangedScan(
    request: AnalyticsScanRequest,
    signal?: AbortSignal,
    onProgress?: (progress: IndexingProgress) => void,
  ): Promise<AnalyticsScanResult | undefined> {
    if (!request.files.length || request.files.length > maxFiles) return undefined;
    const cap = request.maxBytes ?? defaultBudget;
    if (!isAbsolute(request.root) || !Number.isSafeInteger(cap) || cap < 1 || cap > maxBudget) return undefined;
    if ((request.antigravity !== undefined && (request.antigravity !== true || request.codex || request.claude)) ||
        (request.codex?.projectNamespace !== undefined && !handlePattern.test(request.codex.projectNamespace)) ||
        (request.claude && (request.codex || !handlePattern.test(request.claude.identityNamespace) ||
        (request.claude.analyzeContent !== undefined && request.claude.analyzeContent !== true)))) {
      return undefined;
    }
    if (request.codex?.proofTargets && Object.keys(request.codex.proofTargets).length > 0) return undefined;
    const allowZst = !!request.codex;
    const handles = new Set<string>();
    for (const file of request.files) {
      if (!handlePattern.test(file.handle) || handles.has(file.handle)) return undefined;
      handles.add(file.handle);
      const prev = request.previous[file.handle];
      if (!prev || prev.discardingLine || prev.byteOffset !== prev.size) return undefined;
      const isZst = file.relativePath.endsWith('.jsonl.zst');
      if (isZst) {
        if (prev.content) return undefined;
      } else if ((request.codex?.verifyCopies || prev.content) && !prev.content?.digest) {
        return undefined;
      }
      if (!safeWarmSourcePath(request.root, file.relativePath, allowZst)) return undefined;
    }

    let canonicalRoot: string;
    try {
      const root = resolve(request.root);
      const rootInfo = await lstat(root);
      if (!rootInfo.isDirectory()) return undefined;
      canonicalRoot = await realpath(root);
      const canonicalInfo = await lstat(canonicalRoot);
      if (!canonicalInfo.isDirectory() || canonicalInfo.dev !== rootInfo.dev || canonicalInfo.ino !== rootInfo.ino) {
        return undefined;
      }
    } catch {
      return undefined;
    }

    const scanned: Record<string, AnalyticsScannedFile> = {};
    let next = 0;
    let changed = false;
    await Promise.all(Array.from({ length: Math.min(warmCheckConcurrency, request.files.length) }, async () => {
      while (!changed && next < request.files.length) {
        signal?.throwIfAborted();
        const file = request.files[next++];
        if (!file) continue;
        const prev = request.previous[file.handle];
        const fullPath = safeWarmSourcePath(canonicalRoot, file.relativePath, allowZst);
        if (!prev || !fullPath) { changed = true; return; }
        try {
          const info = await lstat(fullPath);
          if (!info.isFile() || relative(fullPath, await realpath(fullPath)) !== '') {
            changed = true;
            return;
          }
          if (info.dev !== prev.dev || info.ino !== prev.ino || info.size !== prev.size || info.mtimeMs !== prev.mtimeMs) {
            changed = true;
            return;
          }
          const entry: AnalyticsScannedFile = {
            cursor: prev,
            completeLines: 0,
            reset: false,
            ...(request.codex && { codex: { state: request.codex.previous[file.handle] ?? {}, records: [] } }),
            ...(request.claude && { claude: { records: [], projects: {}, ...(request.claude.analyzeContent && { inputs: [] }) } }),
            ...(request.antigravity && { antigravity: [] }),
          };
          scanned[file.handle] = entry;
        } catch {
          changed = true;
          return;
        }
      }
    }));
    if (changed) return undefined;
    signal?.throwIfAborted();
    onProgress?.({ state: 'complete', filesCompleted: request.files.length, filesTotal: request.files.length, bytesRead: 0 });
    return { files: scanned, bytesRead: 0, budgetExhausted: false };
  }
}
