export type MultiAccountProvider = 'codex' | 'claude' | 'antigravity';
export type DesktopRestartMode = 'off' | 'manual' | 'auto';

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
  provider: 'codex' | 'claude';
  accountId: string;
}

export type AccountSwitchMessage =
  | ({ type: 'accounts:action'; action: 'switch' } & AccountSwitchRequest)
  | { type: 'accounts:switch-state'; busy: boolean };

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
