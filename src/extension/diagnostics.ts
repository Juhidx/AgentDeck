import { accountDiagnostics } from '../runtime/accounts/diagnostics';
import type { AccountVaultRegistry } from '../runtime/accounts/registry';
import { readBackgroundFailures } from '../runtime/background-diagnostics';
import { inspectProviderHooks, inspectProviderRegistrations } from '../runtime/diagnostics';
import { inspectCompanion } from '../runtime/install';
import { isProvider, PROVIDER_CATALOG, type Provider } from '../shared/providers';
import type { QuotaRefreshResult } from '../shared/quotas';
import type { HookCardsUpdate, HookCardStatus } from '../shared/rpc';
import { codexAccountsManager, coexistingExtensions } from './coexisting-extensions';
import type { ExtensionSettingsService } from './settings';

type QuotaPreferences = Pick<ExtensionSettingsService, 'antigravityEnabled' | 'copilotEnabled' | 'claudeUsageEnabled' | 'fileQuotaEnabled'>;

export async function collectHookCardStatuses(): Promise<HookCardsUpdate['providers']> {
  const [cursor, kimi, companion] = await Promise.all([
    inspectProviderHooks('cursor'), inspectProviderHooks('kimi'), inspectCompanion(),
  ]);
  const status = (state: typeof cursor.state): HookCardStatus => {
    if (state === 'unsupported') return 'unreadable';
    if (state === 'configured' && companion.state !== 'installed') return 'runtime-unavailable';
    return state;
  };
  return { cursor: status(cursor.state), kimi: status(kimi.state) };
}

export async function collectDiagnostics(vaults: AccountVaultRegistry, preferences: QuotaPreferences,
  quotas: QuotaRefreshResult | undefined, extensionVersion: string, quotaNexusImported: boolean) {
  const extensions = coexistingExtensions();
  const accountManagerState = extensions.find(extension => extension.id === codexAccountsManager)?.state ?? 'inactive';
  const [accounts, companion, providers, backgroundFailures] = await Promise.all([
    accountDiagnostics({ vaults, codexAccountsManager: accountManagerState }),
    inspectCompanion(),
    Promise.all(Object.keys(PROVIDER_CATALOG).filter(isProvider).map(async provider => ({
      provider,
      quota: quotaHealth(provider, preferences, quotas),
      ...await inspectProviderRegistrations(provider),
    }))),
    readBackgroundFailures(),
  ]);
  const warnings: string[] = extensions.filter(extension => extension.state !== 'inactive').map(extension => extension.warning);
  if (accounts.vaultLocation === 'outside-profile') {
    warnings.push('The account vault is outside the Windows user profile.');
  }
  if (accounts.claude.credentialStore === 'keychain-unsupported') {
    warnings.push('Claude Code account switching requires a file-based profile when the default profile uses macOS Keychain.');
  }
  return {
    ...accounts,
    extensionVersion,
    companion,
    quotaNexusImported,
    claudeRemoteUsage: preferences.claudeUsageEnabled ? 'enabled' : 'off',
    providers,
    backgroundFailures,
    extensions: extensions.map(({ id, name, state }) => ({ id, name, state })),
    warnings,
  };
}

function quotaHealth(provider: Provider, preferences: QuotaPreferences, quotas: QuotaRefreshResult | undefined) {
  if (provider === 'cursor' || provider === 'kimi') return 'unsupported';
  if (!preferences.fileQuotaEnabled(provider)) return 'disabled';
  if ((provider === 'antigravity' && !preferences.antigravityEnabled) || (provider === 'copilot' && !preferences.copilotEnabled)) return 'disabled';
  return quotas?.profiles[provider]?.status ?? 'not-checked';
}
