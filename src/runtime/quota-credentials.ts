import type { AccountSummary, ProviderAccountsState } from '../shared/accounts';

export interface QuotaCredential {
  accessToken: string;
  workspaceId?: string;
  authState: Extract<AccountSummary['authState'], 'ok' | 'expired'>;
}

export interface SavedAccountCredentialProvider {
  list(): Promise<Pick<ProviderAccountsState, 'accounts' | 'activeAccountId'>>;
  readQuotaCredential(account: AccountSummary): Promise<QuotaCredential | undefined>;
}
