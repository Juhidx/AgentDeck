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

function safeWarmSourcePath(root: string, value: string, allowZst: boolean): string | undefined {
  const parts = value.split(/[\\/]/);
  const validExt = value.endsWith('.jsonl') || (allowZst && value.endsWith('.jsonl.zst'));
  if (!validExt || isAbsolute(value) || parts.some(part => !part || part === '.' || part === '..' || /[:\0]/.test(part))) {
    return undefined;
  }
  return join(root, ...parts);
}

export class AnalyticsWorkerClient {
  constructor(
    private readonly entry = join(runtimeDistributionDirectory, 'analytics', 'worker.js'),
    private readonly createWorker: (entry: string, request: AnalyticsScanRequest) => Worker =
      (workerEntry, request) => new Worker(workerEntry, { workerData: request, env: {}, execArgv: [] }),
  ) {}

  async scan(request: AnalyticsScanRequest, signal?: AbortSignal,
    onProgress?: (progress: IndexingProgress) => void): Promise<AnalyticsScanResult> {
    signal?.throwIfAborted();
    const warm = await this.tryWarmUnchangedScan(request, signal, onProgress);
    if (warm) return warm;
    const worker = this.createWorker(this.entry, request);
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
