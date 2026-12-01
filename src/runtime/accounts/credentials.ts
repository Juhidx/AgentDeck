import { join } from 'node:path';
import { AccountSummary } from '../../shared/accounts';
import { json, object, RuntimeError } from '../files';
import { claudeHome, codexHome } from '../paths';
import { useClaudeKeychain } from '../quotas/claude-transport';
import { validBearer } from '../quotas/provider-usage';
import { codexTokenClaims } from '../sources/codex-auth';
import { accountPlan } from './index-store';
import { readAccountFile } from './private-files';

export const credentialFileLimit = 256 * 1024;
const openAiClaims = 'https://api.openai.com/auth';

export interface CapturedCredential {
  content: Buffer;
  identity: string;
  authState: Extract<AccountSummary['authState'], 'ok' | 'expired'>;
  planTier?: string;
}

export interface CredentialFileSource {
  readonly provider: 'codex' | 'claude';
  readonly name: string;
  capture(now: number): Promise<CapturedCredential>;
}

export class CodexCredentialFile implements CredentialFileSource {
  readonly provider = 'codex';
  readonly name = 'Codex';

  constructor(private readonly profile = codexHome) {}

  async capture(now: number): Promise<CapturedCredential> {
    const saved = await readCredential(join(this.profile(), 'auth.json'), 'Codex');
    if (!saved) throw new RuntimeError('No Codex ChatGPT credentials file was found.');
    const tokens = object(saved.body?.tokens);
    const access = tokens?.access_token;
    const authMode = saved.body?.auth_mode;
    if (!validBearer(access) || (authMode !== undefined && authMode !== 'chatgpt' && authMode !== 'chatgptAuthTokens' &&
        authMode !== 'chatgpt_auth_tokens')) {
      throw new RuntimeError('Import requires a Codex ChatGPT sign-in.');
    }
    const accessClaims = codexTokenClaims(access);
    const idClaims = codexTokenClaims(tokens?.id_token);
    const accountClaims = object(idClaims?.[openAiClaims]) ?? object(accessClaims?.[openAiClaims]);
    const workspace = localIdentifier(tokens?.account_id) ?? localIdentifier(accountClaims?.chatgpt_account_id);
    const user = localIdentifier(accountClaims?.chatgpt_user_id) ?? localIdentifier(accountClaims?.user_id) ?? localIdentifier(idClaims?.sub);
    const owner = localIdentifier(tokens?.login_owner_id);
    // Claims are hints for local deduplication. No authentication decision is based on them.
    const identity = workspace && user ? json(['workspace-user', workspace, user]) :
      owner ? json(['login', owner]) : json(['credential', validBearer(tokens?.refresh_token) ? tokens.refresh_token : access]);
    return captured(saved.content, identity, expireAt(accessClaims?.exp, 1000), accountPlan(accountClaims?.chatgpt_plan_type), now);
  }
}

export class ClaudeCredentialFile implements CredentialFileSource {
  readonly provider = 'claude';
  readonly name = 'Claude Code';

  constructor(private readonly profile = claudeHome) {}

  async capture(now: number): Promise<CapturedCredential> {
    const profile = this.profile();
    if (useClaudeKeychain(profile)) {
      // The default macOS profile can have a stale file alongside its active Keychain entry.
      throw new RuntimeError('Import from the default Claude Code macOS profile requires Keychain support.');
    }
    const saved = await readCredential(join(profile, '.credentials.json'), 'Claude Code');
    if (!saved) throw new RuntimeError('No Claude Code credentials file was found.');
    const oauth = object(saved.body?.claudeAiOauth);
    const access = oauth?.accessToken;
    if (!validBearer(access)) throw new RuntimeError('Import requires a Claude Code subscription sign-in.');
    const identity = json(['credential', validBearer(oauth?.refreshToken) ? oauth.refreshToken : access]);
    return captured(saved.content, identity, expireAt(oauth?.expiresAt, 1), accountPlan(oauth?.subscriptionType), now);
  }
}

async function readCredential(path: string, name: string) {
  const content = await readAccountFile(path, credentialFileLimit);
  if (!content) return;
  try {
    return { content, body: object(JSON.parse(content.toString('utf8').replace(/^\uFEFF/, ''))) };
  } catch {
    throw new RuntimeError(`${name} credentials are malformed.`);
  }
}

function localIdentifier(value: unknown): string | undefined {
  if (typeof value === 'string' && /^[a-z\d_.:@|\-]{1,256}$/i.test(value)) return value;
}

function expireAt(value: unknown, scale: number): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && Number.isSafeInteger(value * scale)) {
    return value * scale;
  }
}

function captured(content: Buffer, identity: string, expiry: number | undefined, planTier: string | undefined, now: number): CapturedCredential {
  return { content, identity, authState: expiry !== undefined && expiry <= now ? 'expired' : 'ok', ...(planTier && { planTier }) };
}
