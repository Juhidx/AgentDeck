import { LegacyCodexImportResult } from '../../shared/accounts';
import { json, object, RuntimeError } from '../files';
import { validBearer } from '../../shared/validation';
import { codexTokenClaims } from '../sources/codex-auth';
import { localIdentifier } from './credentials';
import { accountLabel, maxSavedAccounts } from './index-store';
import { readAccountFile } from './private-files';
import type { CredentialImportVault, SavedAccountImport } from './capabilities';

const maxImportBytes = 64 * 1024 * 1024;
const compactJwt = /^[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+$/i;

export async function importLegacyCodexAccounts(path: string, vault: CredentialImportVault, now = Date.now()): Promise<LegacyCodexImportResult> {
  if (vault.provider !== 'codex') throw new RuntimeError('Codex JSON can only be imported into the Codex vault.');
  const contents = await readAccountFile(path, maxImportBytes);
  if (!contents) throw new RuntimeError('The selected Codex JSON file was not found.');
  let value: unknown;
  try {
    value = JSON.parse(contents.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new RuntimeError('The selected Codex file contains malformed JSON.');
  }

  const root = object(value);
  if (Array.isArray(root?.accounts) && root.accounts.every(entry => !object(object(entry)?.tokens))) {
    throw new RuntimeError('This Codex Accounts Manager index backup contains metadata only. Restore it in Codex Accounts Manager and export the accounts as Shared JSON.');
  }
  const entries = Array.isArray(value) ? value : [value];
  if (entries.length > maxSavedAccounts) throw new RuntimeError('The selected Codex JSON contains too many accounts.');
  const credentials = entries.flatMap(entry => {
    const imported = readCredential(entry, now);
    return imported ? [imported] : [];
  });
  if (!credentials.length) throw new RuntimeError('The selected Codex JSON contains no usable ChatGPT account credentials.');
  const result = await vault.importSavedCredentials(credentials);
  return { ...result, skippedInvalid: entries.length - credentials.length };
}

function readCredential(input: unknown, now: number): SavedAccountImport | undefined {
  const entry = object(input);
  const tokens = object(entry?.tokens);
  const authMode = entry?.auth_mode;
  if (!entry || !tokens || (authMode != null && authMode !== 'chatgpt' && authMode !== 'oauth')) return;
  if (entry.OPENAI_API_KEY || entry.openai_api_key) return;

  const { access_token, id_token, refresh_token } = tokens;
  if (!validBearer(access_token) || !validBearer(id_token) || !compactJwt.test(id_token) || !codexTokenClaims(id_token) ||
      (refresh_token != null && refresh_token !== '' && !validBearer(refresh_token))) return;
  if (tokens.account_id != null && entry.account_id != null && tokens.account_id !== entry.account_id) return;
  const rawAccountId = tokens.account_id ?? entry.account_id;
  const accountId = localIdentifier(rawAccountId);
  if (rawAccountId != null && !accountId) return;
  const ownerId = localIdentifier(tokens.login_owner_id);

  const label = importLabel(entry.account_name, [access_token, id_token, refresh_token, accountId, ownerId, entry.user_id, entry.id]);
  const content = Buffer.from(json({
    auth_mode: 'chatgpt', OPENAI_API_KEY: null,
    tokens: {
      access_token, id_token, refresh_token: refresh_token ?? '',
      ...(accountId && { account_id: accountId }), ...(ownerId && { login_owner_id: ownerId }),
    },
    last_refresh: importedRefreshTime(entry.last_refresh, access_token, now),
  }));
  return { content, ...(label && { label }) };
}

function importLabel(input: unknown, privateValues: readonly unknown[]): string | undefined {
  if (typeof input !== 'string' || input.length > 200 ||
      privateValues.some(value => typeof value === 'string' && value.length > 3 && input.includes(value))) return;
  try {
    return accountLabel(input);
  } catch {
    // An unusable label falls back to the vault's default account name.
  }
}

function importedRefreshTime(saved: unknown, accessToken: string, now: number): string {
  const timestamp = typeof saved === 'string' ? Date.parse(saved) : NaN;
  if (Number.isFinite(timestamp) && timestamp <= now) return new Date(timestamp).toISOString();
  const issuedAt = codexTokenClaims(accessToken)?.iat;
  if (typeof issuedAt === 'number' && issuedAt > 0 && issuedAt * 1000 <= now) return new Date(issuedAt * 1000).toISOString();
  // Shared exports can lack a refresh timestamp. An old value lets Codex apply its normal refresh policy.
  return new Date(0).toISOString();
}
