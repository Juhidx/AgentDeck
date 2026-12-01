import { join } from 'node:path';
import { hash, RuntimeError } from './files';

export const defaultQuotaAccount = 'default';

export function isQuotaAccountId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z\d_-]{1,100}$/.test(value);
}

export function quotaSnapshotPath(home: string, provider: string, providerHome: string, accountId: string): string {
  if (!isQuotaAccountId(accountId)) throw new RuntimeError('Invalid quota account ID.');
  const suffix = accountId === defaultQuotaAccount ? '' : `-${accountId}`;
  return join(home, 'quotas', `${provider}-${hash(providerHome)}${suffix}.json`);
}
