import { PROVIDER_CATALOG } from './providers';
import { object, percentage } from './validation';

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

export function readAutoSwitchSettings(value: unknown): AutoSwitchSettings | undefined {
  const settings = object(value);
  if (!settings) return;
  const { enabled, weeklyRemainingThreshold, fiveHourRemainingThreshold, lockDurationMinutes,
    codexDesktopRestart, codexBackgroundTokenRefresh } = settings;
  if (typeof enabled !== 'boolean' || !percentage(weeklyRemainingThreshold) ||
      (fiveHourRemainingThreshold !== null && !percentage(fiveHourRemainingThreshold)) ||
      typeof lockDurationMinutes !== 'number' || !Number.isSafeInteger(lockDurationMinutes) || lockDurationMinutes < 0 ||
      (codexDesktopRestart !== undefined && !isDesktopRestartMode(codexDesktopRestart)) ||
      (codexBackgroundTokenRefresh !== undefined && typeof codexBackgroundTokenRefresh !== 'boolean')) return;
  return { enabled, weeklyRemainingThreshold, fiveHourRemainingThreshold, lockDurationMinutes,
    ...(codexDesktopRestart && { codexDesktopRestart }),
    ...(codexBackgroundTokenRefresh !== undefined && { codexBackgroundTokenRefresh }) };
}

export function isSavedAccountId(value: unknown): value is string {
  return typeof value === 'string' && /^acct_[a-z\d_-]{1,90}$/.test(value);
}

export interface AccountSummary {
  /** Explorer-only readings attached after loading the saved account list. */
  weeklyReadings?: readonly import('./quotas').QuotaSample[];
  portableOwner?: string;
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

export interface AccountBackupSummary {
  backupId: string;
  createdAt: string;
}

export function describeAccountBackup(value: unknown): AccountBackupSummary | undefined {
  if (typeof value !== 'string') return;
  const parts = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[a-f\d]{12}$/.exec(value);
  if (!parts) return;
  const [, year, month, day, hour, minute, second] = parts;
  const createdAt = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
  const millis = Date.parse(createdAt);
  if (Number.isFinite(millis) && new Date(millis).toISOString() === createdAt) return { backupId: value, createdAt };
}

export function isAccountBackupId(value: unknown): value is string {
  return describeAccountBackup(value) !== undefined;
}

export interface AccountRestoreResult {
  backupId: string;
  changed: boolean;
  previousBackupId?: string;
  account?: AccountSummary;
}
