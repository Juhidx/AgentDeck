import { agentDeckHome } from '../paths';
import type { QuotaCredentialVault } from '../quota-credentials';
import { AntigravityAccountVault } from './antigravity';
import type {
  AccountVault, AutoSwitchCapableVault, BackupCapableVault, CredentialImportVault,
  DesktopRestartVault, HubAccountVault,
} from './capabilities';
import { ClaudeCredentialFile, CodexCredentialFile } from './credentials';
import { FileAccountVault } from './vault';

interface VaultCapabilities {
  backup: BackupCapableVault;
  autoSwitch: AutoSwitchCapableVault;
  quotaCredential: QuotaCredentialVault;
  credentialImport: CredentialImportVault;
  desktopRestart: DesktopRestartVault;
  hub: HubAccountVault;
}

const capabilityMethods = {
  backup: ['listBackups', 'backupCurrent', 'restoreBackup'],
  autoSwitch: ['updateAutoSwitchSettings', 'setAutoSwitchLock', 'switchForQuota'],
  quotaCredential: ['readQuotaCredential'],
  credentialImport: ['importSavedCredentials'],
  desktopRestart: ['desktopRestartMode'],
  hub: ['observe'],
} as const satisfies { [K in keyof VaultCapabilities]: readonly (keyof VaultCapabilities[K])[] };

export class AccountVaultRegistry {
  private readonly vaults = new Map<string, AccountVault>();

  constructor(vaults: readonly AccountVault[]) {
    for (const vault of vaults) this.vaults.set(vault.provider, vault);
  }

  find(provider: string): AccountVault | undefined {
    return this.vaults.get(provider);
  }

  list(): readonly AccountVault[] {
    return [...this.vaults.values()];
  }

  capability<K extends keyof VaultCapabilities>(provider: string, key: K): VaultCapabilities[K] | undefined {
    const vault = this.find(provider);
    if (vault && capabilityMethods[key].every(method => typeof Reflect.get(vault, method) === 'function')) {
      return vault as AccountVault & VaultCapabilities[K];
    }
  }
}

export function createAccountVaultRegistry(home = agentDeckHome(), warn?: (message: string) => void,
  antigravity = new AntigravityAccountVault(home, warn), allowCodexTokenRefresh?: () => boolean): AccountVaultRegistry {
  return new AccountVaultRegistry([
    new FileAccountVault(new CodexCredentialFile(), home, warn, undefined, allowCodexTokenRefresh),
    new FileAccountVault(new ClaudeCredentialFile(), home, warn),
    antigravity,
  ]);
}
