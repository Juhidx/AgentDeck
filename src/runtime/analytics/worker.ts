import { parentPort, workerData } from 'node:worker_threads';
import { scanAnalyticsLogs } from './log-scan';
import type { AnalyticsScanRequest, AnalyticsWorkerMessage } from './worker-contract';

const port = parentPort;
if (port) {
  const controller = new AbortController();
  const send = (message: AnalyticsWorkerMessage) => port.postMessage(message);
  port.once('message', () => controller.abort());
  void scanAnalyticsLogs(workerData as AnalyticsScanRequest, controller.signal,
    progress => send({ type: 'progress', progress }))
    .then(result => send({ type: 'result', result }), () => send({ type: 'failed' }))
    .finally(() => port.close());
}
