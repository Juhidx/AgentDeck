import { accountDiagnostics } from '../runtime/accounts/diagnostics';
import type { AccountVaultRegistry } from '../runtime/accounts/registry';
import { inspectProviderRegistrations } from '../runtime/diagnostics';
import { inspectCompanion } from '../runtime/install';
import { isProvider, PROVIDER_CATALOG, type Provider } from '../shared/providers';
import type { QuotaRefreshResult } from '../shared/quotas';
import { coexistingExtensions, codexAccountsManagerStatus } from './coexisting-extensions';
import type { ExtensionSettingsService } from './settings';

type QuotaPreferences = Pick<ExtensionSettingsService, 'antigravityEnabled' | 'copilotEnabled' | 'claudeUsageEnabled'>;

export async function collectDiagnostics(vaults: AccountVaultRegistry, preferences: QuotaPreferences,
  quotas: QuotaRefreshResult | undefined, extensionVersion: string, quotaNexusImported: boolean) {
  const extensions = coexistingExtensions();
  const [accounts, companion, providers] = await Promise.all([
    accountDiagnostics({ vaults, codexAccountsManager: codexAccountsManagerStatus() }),
    inspectCompanion(),
    Promise.all(Object.keys(PROVIDER_CATALOG).filter(isProvider).map(async provider => ({
      provider,
      quota: quotaHealth(provider, preferences, quotas),
      ...await inspectProviderRegistrations(provider),
    }))),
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
    extensions: extensions.map(({ id, name, state }) => ({ id, name, state })),
    warnings,
  };
}

function quotaHealth(provider: Provider, preferences: QuotaPreferences, quotas: QuotaRefreshResult | undefined) {
  if (provider === 'cursor' || provider === 'kimi') return 'unsupported';
  if ((provider === 'antigravity' && !preferences.antigravityEnabled) || (provider === 'copilot' && !preferences.copilotEnabled)) return 'disabled';
  return quotas?.profiles[provider]?.status ?? 'not-checked';
}
