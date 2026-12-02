export type MultiAccountProvider = 'codex' | 'claude' | 'antigravity';
export type DesktopRestartMode = 'off' | 'manual' | 'auto';
export const fileAccountProviders = ['codex', 'claude'] as const;
export type FileAccountProvider = typeof fileAccountProviders[number];

export interface AutoSwitchPolicy {
  enabled: boolean;
  weeklyRemainingThreshold: number;
  fiveHourRemainingThreshold?: number;
  lockDurationMinutes: number;
  codexBackgroundTokenRefresh?: boolean;
  codexDesktopRestart?: DesktopRestartMode;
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

export interface AccountSwitchRequest {
  provider: FileAccountProvider;
  accountId: string;
}

export type AccountPanelRequest =
  | { type: 'accounts:read'; provider: FileAccountProvider; requestId: string }
  | ({ type: 'accounts:action'; action: 'switch' } & AccountSwitchRequest)
  | { type: 'accounts:action'; action: 'importCurrent' | 'backup'; provider: FileAccountProvider }
  | { type: 'accounts:action'; action: 'restore'; provider: FileAccountProvider; backupId: string };

export type AccountPanelUpdate = {
  type: 'accounts:details';
  provider: FileAccountProvider;
  requestId: string;
} & (
  | { status: 'available'; accounts: AccountSummary[]; backups: AccountBackupSummary[] }
  | { status: 'unavailable' }
);

export type AccountPanelMessage = AccountPanelUpdate | { type: 'accounts:busy'; busy: boolean };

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
