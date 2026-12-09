import type {
  AccountBackupSummary, AccountRestoreResult, AccountSummary, AccountSwitchResult, AutoSwitchSettings,
  DesktopRestartMode, FileAccountProvider, MultiAccountProvider, ProviderAccountsState,
} from '../../shared/accounts';
import type { AccountQuotaCardSnapshot } from '../../shared/quotas';
import type { AntigravityHubAccount } from '../sources/antigravity-hub';

export type CredentialStore = 'file' | 'unsupported-or-unreadable' | 'keychain-unsupported' | 'hub-managed';

export interface CredentialStoreContext {
  platform: NodeJS.Platform;
  userHome: string;
  claudeProfile?: string;
  codexStore?: { switchPath(): Promise<string> };
}

export interface AccountVault {
  readonly provider: MultiAccountProvider;
  list(): Promise<ProviderAccountsState>;
  importCurrent(label?: string): Promise<AccountSummary>;
  rename(accountId: string, label: string): Promise<AccountSummary>;
  switchTo(accountId: string): Promise<AccountSwitchResult>;
  credentialStore(context: CredentialStoreContext): Promise<CredentialStore>;
}

export interface BackupCapableVault {
  listBackups(): Promise<AccountBackupSummary[]>;
  backupCurrent(): Promise<AccountBackupSummary>;
  restoreBackup(backupId: string): Promise<AccountRestoreResult>;
}

export interface QuotaSwitchResult extends AccountSwitchResult {
  fromAccountLabel: string;
  occurredAt: string;
}

export interface AutoSwitchCapableVault {
  readonly provider: FileAccountProvider;
  updateAutoSwitchSettings(settings: AutoSwitchSettings): Promise<void>;
  setAutoSwitchLock(locked: boolean): Promise<void>;
  switchForQuota(cards: readonly AccountQuotaCardSnapshot[], allowed: () => boolean): Promise<QuotaSwitchResult | undefined>;
}

export interface SavedAccountImport {
  content: Buffer;
  label?: string;
}

export interface CredentialImportVault {
  readonly provider: FileAccountProvider;
  importSavedCredentials(entries: readonly SavedAccountImport[]): Promise<{ accounts: AccountSummary[]; skippedDuplicates: number }>;
}

export interface DesktopRestartVault {
  desktopRestartMode(): Promise<DesktopRestartMode>;
}

export interface HubAccountVault {
  observe(readings: readonly AntigravityHubAccount[], active?: AntigravityHubAccount, label?: string):
    Promise<{ state: ProviderAccountsState; ids: Map<string, string> }>;
}
