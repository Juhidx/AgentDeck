import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { IndexingProgress } from '../../shared/analytics';
import { RuntimeError } from '../files';
import { runtimeDistributionDirectory } from '../paths';
import type { AnalyticsScanRequest, AnalyticsScanResult, AnalyticsWorkerMessage } from './worker-contract';

export class AnalyticsWorkerClient {
  constructor(private readonly entry = join(runtimeDistributionDirectory, 'analytics', 'worker.js')) {}

  async scan(request: AnalyticsScanRequest, signal?: AbortSignal,
    onProgress?: (progress: IndexingProgress) => void): Promise<AnalyticsScanResult> {
    signal?.throwIfAborted();
    const worker = new Worker(this.entry, { workerData: request, env: {}, execArgv: [] });
    let abort: (() => void) | undefined;
    let cancelTimer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<AnalyticsScanResult>((resolve, reject) => {
        const fail = (message: string) => reject(signal?.aborted ? signal.reason as Error : new RuntimeError(message));
        worker.once('error', () => fail('The analytics indexing worker failed.'));
        worker.once('exit', () => fail('The analytics indexing worker exited without a result.'));
        worker.on('message', (message: AnalyticsWorkerMessage) => {
          if (signal?.aborted) {
            if (message.type !== 'progress') fail('The analytics indexing pass was cancelled.');
            return;
          }
          if (message.type === 'result') {
            resolve(message.result);
          } else if (message.type === 'failed') {
            fail('The analytics indexing pass failed.');
          } else {
            try {
              onProgress?.(message.progress);
            } catch (error) {
              reject(error instanceof Error ? error : new RuntimeError('Analytics progress handling failed.'));
            }
          }
        });
        abort = () => {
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
}
