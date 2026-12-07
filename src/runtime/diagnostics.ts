import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { PROVIDER_CATALOG, type Provider } from '../shared/providers';
import { isRelayProvider, routeForProvider } from '../shared/relay';
import { defaultHookMigrationService } from './hooks/config';
import { defaultHookRegistry } from './hooks/registry';
import { installedRuntime, launcherPath } from './install';
import { defaultMcpMigrationService } from './relay/mcp-migration';

export async function inspectCompanion() {
  try {
    const installed = await installedRuntime();
    if (!installed) return { state: 'not-installed' as const };
    const version = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-(?:alpha|beta|rc)(?:\.\d{1,5})?)?$/.test(installed.version)
      ? installed.version : 'unknown';
    const [node, launcher] = await Promise.all([
      access(installed.node, constants.X_OK).then(() => true, () => false),
      access(launcherPath(), constants.R_OK).then(() => true, () => false),
    ]);
    return { state: node && launcher ? 'installed' as const : 'incomplete' as const, version, node, launcher };
  } catch {
    return { state: 'unreadable' as const };
  }
}

export async function inspectProviderRegistrations(provider: Provider) {
  const [hooks, mcp] = await Promise.all([inspectHooks(provider), inspectMcp(provider)]);
  return { hooks, mcp };
}

async function inspectHooks(provider: Provider) {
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
