import { parentPort, workerData } from 'node:worker_threads';
import { scanAnalyticsLogs } from './log-scan';
import type { AnalyticsScanRequest, AnalyticsWorkerCommand, AnalyticsWorkerMessage } from './worker-contract';

function isPooledMode(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'pooled' in value && (value as { pooled?: unknown }).pooled === true;
}

const port = parentPort;
if (port) {
  const send = (message: AnalyticsWorkerMessage) => port.postMessage(message);
  if (isPooledMode(workerData)) {
    let active: { id: number; controller: AbortController } | undefined;
    port.on('message', (command: AnalyticsWorkerCommand) => {
      if (command.type === 'cancel') {
        if (active?.id === command.id) active.controller.abort();
        return;
      }
      if (command.type !== 'scan') return;
      active?.controller.abort();
      const controller = new AbortController();
      const current = { id: command.id, controller };
      active = current;
      void scanAnalyticsLogs(command.request, controller.signal,
        progress => send({ type: 'progress', id: command.id, progress }))
        .then(result => send({ type: 'result', id: command.id, result }), () => send({ type: 'failed', id: command.id }))
        .finally(() => {
          if (active === current) active = undefined;
        });
    });
  } else {
    const controller = new AbortController();
    port.once('message', () => controller.abort());
    void scanAnalyticsLogs(workerData as AnalyticsScanRequest, controller.signal,
      progress => send({ type: 'progress', progress }))
      .then(result => send({ type: 'result', result }), () => send({ type: 'failed' }))
      .finally(() => port.close());
  }
}
