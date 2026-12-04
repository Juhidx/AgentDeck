import { posix, win32 } from 'node:path';
import { relayModelPattern, type RelayModelOverrides } from '../shared/relay';
import { object } from './files';
import { redactCredentials } from './private-text';

export const relayJobOwner = 'agentdeck-relay-v1';
export const relayRunParts = ['.worker-state', 'durable-jobs', 'runs'] as const;
export const relayStageParts = ['.worker-state', 'agentdeck-workspaces'] as const;
export const relayStageKind = 'agentdeck-relay-stage';
export const maxRelayStageManifestBytes = 256 * 1024;

const knownEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function readRelayOverrides(value: unknown): RelayModelOverrides | undefined {
  const { model, reasoningEffort } = object(value) ?? {};
  const safeModel = typeof model === 'string' && relayModelPattern.test(model) &&
    !posix.isAbsolute(model) && !win32.isAbsolute(model) && redactCredentials(model) === model ? model : undefined;
  const effort = typeof reasoningEffort === 'string' && knownEfforts.has(reasoningEffort) ? reasoningEffort : undefined;
  if (safeModel || effort) return { ...(safeModel && { model: safeModel }), ...(effort && { reasoningEffort: effort }) };
}
