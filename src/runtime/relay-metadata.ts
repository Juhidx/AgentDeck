import { posix, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { relayModelPattern, type RelayModelOverrides } from '../shared/relay';
import { errorCode, FileReplacedError, object } from './files';
import { redactCredentials } from './private-text';

export const relayJobOwner = 'agentdeck-relay-v1';
export const relayRunParts = ['.worker-state', 'durable-jobs', 'runs'] as const;
export const relayStageParts = ['.worker-state', 'agentdeck-workspaces'] as const;
export const relayStageKind = 'agentdeck-relay-stage';
export const maxRelayStageManifestBytes = 256 * 1024;

export function recoverableFailureFinishedAt(record: Record<string, unknown>): number | undefined {
  const { finished_at: finishedAt, status, quiescence } = record;
  if (status === 'failed' && object(quiescence)?.state === 'unknown' &&
      typeof finishedAt === 'number' && Number.isSafeInteger(finishedAt) && finishedAt > 0) return finishedAt;
}

const knownEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const readBackoffMs = [20, 40, 80];
const windowsMetadataContention = new Set(['EPERM', 'EACCES', 'EBUSY']);

export async function readRelayMetadata<T>(read: () => Promise<T>): Promise<T> {
  for (const waitMs of readBackoffMs) {
    try {
      return await read();
    } catch (error) {
      const retryable = error instanceof FileReplacedError ||
        (process.platform === 'win32' && windowsMetadataContention.has(errorCode(error) ?? ''));
      if (!retryable) throw error;
      await delay(waitMs);
    }
  }
  return read();
}

export function readRelayOverrides(value: unknown): RelayModelOverrides | undefined {
  const { model, reasoningEffort } = object(value) ?? {};
  const safeModel = typeof model === 'string' && relayModelPattern.test(model) &&
    !posix.isAbsolute(model) && !win32.isAbsolute(model) && redactCredentials(model) === model ? model : undefined;
  const effort = typeof reasoningEffort === 'string' && knownEfforts.has(reasoningEffort) ? reasoningEffort : undefined;
  if (safeModel || effort) return { ...(safeModel && { model: safeModel }), ...(effort && { reasoningEffort: effort }) };
}
