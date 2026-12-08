import { homedir } from 'node:os';
import { agentDeckHome } from '../paths';
import type { CredentialStoreContext } from './capabilities';
import { windowsVaultLocation } from './private-files';
import { AccountVaultRegistry, createAccountVaultRegistry } from './registry';

interface AccountDiagnosticsOptions extends Partial<CredentialStoreContext> {
  home?: string;
  windowsProfile?: string;
  codexAccountsManager?: 'active' | 'enabled' | 'inactive';
  vaults?: AccountVaultRegistry;
}

export async function accountDiagnostics({
  home = agentDeckHome(), platform = process.platform, userHome = homedir(), windowsProfile,
  codexAccountsManager, vaults = createAccountVaultRegistry(home), ...profiles
}: AccountDiagnosticsOptions = {}) {
  const [vaultLocation, entries] = await Promise.all([
    windowsVaultLocation(home, platform, windowsProfile),
    Promise.all(vaults.list().map(async vault =>
      [vault.provider, await vault.credentialStore({ platform, userHome, ...profiles })
        .catch(() => 'unsupported-or-unreadable' as const)] as const)),
  ]);
  const stores = new Map(entries);
  return {
    schemaVersion: 1 as const,
    vaultLocation,
    codex: {
      credentialStore: stores.get('codex') ?? 'unsupported-or-unreadable',
      accountsManager: codexAccountsManager ?? 'unchecked',
    },
    claude: { credentialStore: stores.get('claude') ?? 'unsupported-or-unreadable' },
    antigravity: { credentialStore: stores.get('antigravity') ?? 'unsupported-or-unreadable' },
  };
}
