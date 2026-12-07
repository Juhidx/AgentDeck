import { providerForRoute, relayRouteNames, type McpAdapterStatus, type RelayRoute } from '../../shared/relay';
import { inspectCompanion } from '../install';
import { defaultRelayAdapters, type RelayAdapterRegistry } from './providers/registry';

const probeLifetimeMs = 60_000;
const companionRetryMs = 5000;

export class RelayHealthCache {
  private cached: { statuses: McpAdapterStatus[]; expiresAt: number } | undefined;
  private pending: Promise<McpAdapterStatus[]> | undefined;

  constructor(
    private readonly adapters: Pick<RelayAdapterRegistry, 'get'> = defaultRelayAdapters,
    private readonly companion = inspectCompanion,
    private readonly clock = Date.now,
    private readonly supportsStagedWrites = process.platform === 'win32',
  ) {}

  read(): Promise<McpAdapterStatus[]> {
    if (this.cached && this.cached.expiresAt > this.clock()) return Promise.resolve(this.cached.statuses);
    return this.pending ??= this.probe().then(({ statuses, lifetime }) => {
      this.cached = { statuses, expiresAt: this.clock() + lifetime };
      return statuses;
    }).finally(() => { this.pending = undefined; });
  }

  private async probe() {
    const available = (await this.companion()).state === 'installed';
    const statuses = await Promise.all(relayRouteNames.map(route => this.probeRoute(route, available)));
    return { statuses, lifetime: available ? probeLifetimeMs : companionRetryMs };
  }

  private async probeRoute(route: RelayRoute, companionAvailable: boolean): Promise<McpAdapterStatus> {
    const provider = providerForRoute(route);
    const unavailable = { route, provider, state: 'unavailable' as const, supportsWrite: false };
    const adapter = this.adapters.get(provider);
    if (!companionAvailable || !adapter || !await adapter.readyForRead().catch(() => false)) return unavailable;

    const offersWrite = typeof adapter.prepareWrite === 'function';
    const supportsWrite = offersWrite && this.supportsStagedWrites &&
      await Promise.resolve(adapter.supportsWrite?.() ?? true).catch(() => false);
    return { route, provider, supportsWrite, state: offersWrite && !supportsWrite ? 'degraded' : 'ready' };
  }
}
