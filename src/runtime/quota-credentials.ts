import type { AccountSummary, ProviderAccountsState } from '../shared/accounts';
import { readBoundedFile } from './files';
import { providerResponseLimit } from './http';

export interface QuotaCredential {
  accessToken: string;
  workspaceId?: string;
  authState: Extract<AccountSummary['authState'], 'ok' | 'expired'>;
}

export interface QuotaCredentialVault {
  list(): Promise<Pick<ProviderAccountsState, 'accounts' | 'activeAccountId'>>;
  readQuotaCredential(account: AccountSummary): Promise<QuotaCredential | undefined>;
}

export async function readProviderJson(path: string): Promise<unknown> {
  try {
    const { bytes } = await readBoundedFile(path, { maxBytes: providerResponseLimit, whole: true });
    if (bytes.length) return JSON.parse(bytes.toString('utf8'));
  } catch {
    // Missing or unreadable local sign-in leaves local usage collection available.
  }
}
