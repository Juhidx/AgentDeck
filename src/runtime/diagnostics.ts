import { PROVIDER_CATALOG, type Provider } from '../shared/providers';
import { isRelayProvider, routeForProvider } from '../shared/relay';
import { defaultHookMigrationService } from './hooks/config';
import { defaultHookRegistry } from './hooks/registry';
import { defaultMcpMigrationService } from './relay/mcp-migration';

export async function inspectProviderRegistrations(provider: Provider) {
  const [hooks, mcp] = await Promise.all([inspectProviderHooks(provider), inspectMcp(provider)]);
  return { hooks, mcp };
}

export async function inspectProviderHooks(provider: Provider) {
  if (!PROVIDER_CATALOG[provider].hooks || !defaultHookRegistry.has(provider)) return { state: 'unsupported' as const };
  try {
    const plan = await defaultHookMigrationService.configure(provider, 'plan');
    const state = plan.changes.length || plan.notice ? 'needs-setup' as const : 'configured' as const;
    return { state, legacy: [...new Set(plan.legacy.map(change => change.owner))] };
  } catch {
    return { state: 'unreadable' as const };
  }
}

async function inspectMcp(provider: Provider) {
  if (!isRelayProvider(provider)) return { state: 'unsupported' as const };
  try {
    const registrations = await defaultMcpMigrationService.inspect(routeForProvider(provider));
    return { state: registrations.owned ? 'registered' as const : 'not-configured' as const, ...registrations };
  } catch {
    return { state: 'unreadable' as const };
  }
}
