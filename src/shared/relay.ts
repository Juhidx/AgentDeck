import type { Provider } from './providers';

const relayProviders = ['codex', 'claude', 'antigravity', 'copilot', 'kimi'] as const;
export type RelayProvider = typeof relayProviders[number];

export function isRelayProvider(value: unknown): value is RelayProvider {
  return relayProviders.some(provider => provider === value);
}

export type RelayJobStatus =
  | 'queued' | 'running' | 'cancelling' | 'completed' | 'failed' | 'timed_out' | 'runner_lost' | 'cancelled';

/** Display metadata only. Older Fleet jobs may omit timeout and containment. */
export interface DurableJobSummary {
  jobId: string;
  provider: RelayProvider;
  parentProvider?: Provider | undefined;
  workdirLabel?: string | undefined;
  status: RelayJobStatus;
  startedAt: string;
  lastHeartbeatAt?: string | undefined;
  finishedAt?: string | undefined;
  timeoutSeconds?: number | undefined;
  supervisor?: 'windows-job-object' | 'posix-pgid' | undefined;
}
