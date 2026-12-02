import { join } from 'node:path';
import { QuotaWindow, UsageQuotaSnapshot } from '../shared/quotas';
import { accountLabel } from './accounts/index-store';
import { hash, RuntimeError } from './files';

export const defaultQuotaAccount = 'default';

export interface ScopedQuotaReading {
  provider: UsageQuotaSnapshot['provider'];
  observedAt: string;
  windows: readonly QuotaWindow[];
  accountId?: string;
  accountLabel?: string;
  mirrorsProfile?: boolean;
}

export function quotaAccountLabel(value: unknown, accountId: string): string | undefined {
  if (accountId === defaultQuotaAccount || typeof value !== 'string') return;
  try {
    return accountLabel(value);
  } catch {
    // Keep valid quota data when a local label fails validation.
  }
}

export function isQuotaAccountId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z\d_-]{1,100}$/.test(value);
}

export function quotaSnapshotPath(home: string, provider: string, providerHome: string, accountId: string): string {
  if (!isQuotaAccountId(accountId)) throw new RuntimeError('Invalid quota account ID.');
  const suffix = accountId === defaultQuotaAccount ? '' : `-${accountId}`;
  return join(home, 'quotas', `${provider}-${hash(providerHome)}${suffix}.json`);
}
