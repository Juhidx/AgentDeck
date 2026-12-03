import type { RelayProvider } from '../../shared/relay';

const relayRoutes = {
  codex: 'codex',
  claude: 'claude',
  agy: 'antigravity',
  copilot: 'copilot',
  kimi: 'kimi',
} as const satisfies Record<string, RelayProvider>;

export type RelayRoute = keyof typeof relayRoutes;

export function isRelayRoute(value: string | undefined): value is RelayRoute {
  return value !== undefined && Object.hasOwn(relayRoutes, value);
}

export function providerForRoute(route: RelayRoute): RelayProvider {
  return relayRoutes[route];
}
