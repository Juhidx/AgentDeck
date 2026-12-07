import type { Provider } from './providers';

// The modified Frenemy Codex wrapper accepts this many UTF-8 bytes over stdin.
export const maxRelayPromptBytes = 200_000;
export const relayModelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
export const relayLogStreams = ['stdout', 'stderr', 'runner'] as const;
export type RelayLogStream = typeof relayLogStreams[number];

export interface RelayModelOverrides {
  model?: string;
  reasoningEffort?: string;
}

const relayRoutes = {
  codex: 'codex',
  claude: 'claude',
  agy: 'antigravity',
  copilot: 'copilot',
  kimi: 'kimi',
} as const satisfies Record<string, Provider>;

export type RelayRoute = keyof typeof relayRoutes;
export type RelayProvider = typeof relayRoutes[RelayRoute];
export const relayRouteNames = Object.keys(relayRoutes) as readonly RelayRoute[];

export interface McpAdapterStatus {
  route: RelayRoute;
  provider: RelayProvider;
  state: 'ready' | 'degraded' | 'unavailable';
  supportsWrite: boolean;
  remainingPercent?: number;
}

export interface QuotaAdvisory {
  provider: Provider;
  accountLabel: string;
  windowLabel: string;
  usedPercent: number;
  level: 'warn' | 'critical';
}

export function isRelayRoute(value: unknown): value is RelayRoute {
  return typeof value === 'string' && Object.hasOwn(relayRoutes, value);
}

export function providerForRoute(route: RelayRoute): RelayProvider {
  return relayRoutes[route];
}

export function routeForProvider(provider: RelayProvider): RelayRoute {
  return relayRouteNames.find(route => relayRoutes[route] === provider)!;
}

export function isRelayProvider(value: unknown): value is RelayProvider {
  return Object.values(relayRoutes).some(provider => provider === value);
}

const relayJobLabels = {
  completed: 'Relay job completed',
  failed: 'Relay job failed',
  cancelled: 'Relay job cancelled',
  timed_out: 'Relay job timed out',
} as const;

export type RelayTerminalStatus = keyof typeof relayJobLabels;

export function isRelayTerminalStatus(status: unknown): status is RelayTerminalStatus {
  return typeof status === 'string' && Object.hasOwn(relayJobLabels, status);
}

export function relayJobLabel(status: RelayTerminalStatus): string {
  return relayJobLabels[status];
}

export type RelayJobStatus =
  | 'queued' | 'running' | 'cancelling' | 'runner_lost' | RelayTerminalStatus;

/** A published observation for display. Applying changes requires fresh verification. */
export type RelayQuiescence =
  | { state: 'active' | 'unverified' }
  | { state: 'verified_stopped'; scope: 'job_object' | 'process_group' | 'not_launched' | 'host_reboot' };

/** Display metadata only. Older Fleet jobs may omit timeout and containment. */
export interface DurableJobSummary {
  jobId: string;
  stageId?: string | undefined;
  provider: RelayProvider;
  parentProvider?: Provider | undefined;
  workdirLabel?: string | undefined;
  status: RelayJobStatus;
  startedAt: string;
  lastHeartbeatAt?: string | undefined;
  finishedAt?: string | undefined;
  timeoutSeconds?: number | undefined;
  /** Fleet silence budget in seconds, independent of the worker deadline. */
  maxSilenceSeconds?: number;
  requestedOverrides?: RelayModelOverrides;
  supervisor?: 'windows-job-object' | 'posix-pgid' | undefined;
  quiescence?: RelayQuiescence | undefined;
  canCancel?: true;
}
