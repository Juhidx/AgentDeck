import { homedir } from 'node:os';
import { agentDeckHome, claudeHome } from '../paths';
import { useClaudeKeychain } from '../quotas/claude-transport';
import { CodexCredentialFile } from './credentials';
import { windowsVaultLocation } from './private-files';

interface AccountDiagnosticsOptions {
  home?: string;
  platform?: NodeJS.Platform;
  userHome?: string;
  windowsProfile?: string;
  claudeProfile?: string;
  codexStore?: Pick<CodexCredentialFile, 'switchPath'>;
  codexAccountsManagerActive?: boolean;
}

export async function accountDiagnostics({
  home = agentDeckHome(), platform = process.platform, userHome = homedir(), windowsProfile,
  claudeProfile = claudeHome(), codexStore = new CodexCredentialFile(), codexAccountsManagerActive,
}: AccountDiagnosticsOptions = {}) {
  const [vaultLocation, codexFileSupported] = await Promise.all([
    windowsVaultLocation(home, platform, windowsProfile),
    codexStore.switchPath().then(() => true, () => false),
  ]);
  return {
    schemaVersion: 1 as const,
    vaultLocation,
    codex: {
      credentialStore: codexFileSupported ? 'file' as const : 'unsupported-or-unreadable' as const,
      accountsManager: codexAccountsManagerActive === undefined ? 'unchecked' as const :
        codexAccountsManagerActive ? 'active' as const : 'inactive' as const,
    },
    claude: { credentialStore: useClaudeKeychain(claudeProfile, platform, userHome) ? 'keychain-unsupported' as const : 'file' as const },
    antigravity: { credentialStore: 'hub-managed' as const },
  };
}
