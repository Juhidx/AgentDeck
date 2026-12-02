import { FileAccountProvider } from '../../shared/accounts';
import { agentDeckHome } from '../paths';
import { AntigravityAccountVault } from './antigravity';
import { ClaudeCredentialFile, CodexCredentialFile } from './credentials';
import { AccountVault, FileAccountVault } from './vault';

export class AccountVaultRegistry {
  private readonly vaults = new Map<string, AccountVault>();

  constructor(vaults: readonly AccountVault[]) {
    for (const vault of vaults) this.vaults.set(vault.provider, vault);
  }

  find(provider: string): AccountVault | undefined {
    return this.vaults.get(provider);
  }

  fileVault(provider: FileAccountProvider): FileAccountVault | undefined {
    const vault = this.find(provider);
    return vault instanceof FileAccountVault ? vault : undefined;
  }
}

export function createAccountVaultRegistry(home = agentDeckHome(), warn?: (message: string) => void,
  antigravity = new AntigravityAccountVault(home, warn)): AccountVaultRegistry {
  return new AccountVaultRegistry([
    new FileAccountVault(new CodexCredentialFile(), home, warn),
    new FileAccountVault(new ClaudeCredentialFile(), home, warn),
    antigravity,
  ]);
}
