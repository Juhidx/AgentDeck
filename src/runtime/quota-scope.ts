import { join } from 'node:path';
import { isQuotaAccountId, QuotaWindow, UsageQuotaSnapshot } from '../shared/quotas';
import { hash, RuntimeError } from './files';
import { safeAccountLabel } from './private-text';
export { isQuotaAccountId } from '../shared/quotas';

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
  if (accountId !== defaultQuotaAccount) return safeAccountLabel(value);
}

export function quotaSnapshotPath(home: string, provider: string, providerHome: string, accountId: string): string {
  if (!isQuotaAccountId(accountId)) throw new RuntimeError('Invalid quota account ID.');
  const suffix = accountId === defaultQuotaAccount ? '' : `-${accountId}`;
  return join(home, 'quotas', `${provider}-${hash(providerHome)}${suffix}.json`);
}
