import { PROVIDER_CATALOG } from './providers';

export type DesktopRestartMode = 'off' | 'manual' | 'auto';

export function isDesktopRestartMode(value: unknown): value is DesktopRestartMode {
  return value === 'off' || value === 'manual' || value === 'auto';
}
export const fileAccountProviders = Object.values(PROVIDER_CATALOG).filter(provider => provider.accounts === 'file').map(provider => provider.id);
export type FileAccountProvider = typeof fileAccountProviders[number];
export const multiAccountProviders = Object.values(PROVIDER_CATALOG).filter(provider => provider.accounts !== false).map(provider => provider.id);
export type MultiAccountProvider = typeof multiAccountProviders[number];

export interface AutoSwitchPolicy {
  enabled: boolean;
  weeklyRemainingThreshold: number;
  fiveHourRemainingThreshold?: number;
  lockDurationMinutes: number;
  codexBackgroundTokenRefresh?: boolean;
  codexDesktopRestart?: DesktopRestartMode;
}

export interface AutoSwitchSettings {
  enabled: boolean;
  weeklyRemainingThreshold: number;
  fiveHourRemainingThreshold: number | null;
  lockDurationMinutes: number;
  codexDesktopRestart?: DesktopRestartMode;
  codexBackgroundTokenRefresh?: boolean;
}

export interface AccountSummary {
  accountId: string;
  provider: MultiAccountProvider;
  label: string;
  planTier?: string;
  isActive: boolean;
  storageMode: 'vault-file' | 'macos-keychain' | 'hub-managed';
  lastObservedAt?: string;
  resetGrantCount: number;
  authState: 'ok' | 'expired' | 'missing' | 'unsupported';
}

export interface ProviderAccountsState {
  schemaVersion: 1;
  provider: MultiAccountProvider;
  activeAccountId?: string;
  lockUntil?: string;
  policy: AutoSwitchPolicy;
  accounts: AccountSummary[];
}

export interface AccountSwitchResult {
  account: AccountSummary;
  changed: boolean;
  backupId?: string;
}

export interface LegacyCodexImportResult {
  accounts: AccountSummary[];
  skippedDuplicates: number;
  skippedInvalid: number;
}

export interface AccountSwitchRequest {
  provider: MultiAccountProvider;
  accountId: string;
}

export type AccountPanelRequest =
  | { type: 'accounts:read'; provider: MultiAccountProvider; requestId: string }
  | ({ type: 'accounts:action'; action: 'switch' } & AccountSwitchRequest)
  | { type: 'accounts:action'; action: 'importCurrent'; provider: MultiAccountProvider }
  | { type: 'accounts:action'; action: 'backup'; provider: FileAccountProvider }
  | { type: 'accounts:action'; action: 'signIn' | 'importLegacy'; provider: 'codex' }
  | { type: 'accounts:action'; action: 'signInAntigravity'; provider: 'antigravity' }
  | { type: 'accounts:action'; action: 'restore'; provider: FileAccountProvider; backupId: string }
  | { type: 'accounts:action'; action: 'lock' | 'unlock'; provider: FileAccountProvider }
  | { type: 'accounts:patchPolicy'; provider: FileAccountProvider; settings: AutoSwitchSettings };

export type AccountPanelUpdate = {
  type: 'accounts:details';
  provider: MultiAccountProvider;
  requestId: string;
} & (
  | { status: 'available'; accounts: AccountSummary[]; backups: AccountBackupSummary[];
    policy: AutoSwitchPolicy; lockUntil?: string; autoSwitchBlock?: string }
  | { status: 'unavailable' }
);

export type AccountPanelMessage = AccountPanelUpdate | { type: 'accounts:busy'; busy: boolean }
  | { type: 'accounts:changed' | 'accounts:policySaved'; provider: FileAccountProvider };

export interface AccountBackupSummary {
  backupId: string;
  createdAt: string;
}

export interface AccountRestoreResult {
  backupId: string;
  changed: boolean;
  previousBackupId?: string;
  account?: AccountSummary;
}
