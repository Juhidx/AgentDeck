import { join } from 'node:path';
import { AccountSummary } from '../../shared/accounts';
import { PROVIDER_CATALOG } from '../../shared/providers';
import { json, object, RuntimeError } from '../files';
import { validBearer } from '../../shared/validation';
import { claudeHome, codexHome, useClaudeKeychain } from '../paths';
import { codexTokenClaims } from '../sources/codex-auth';
import { CodexTokenRefresh, TokenRefreshStrategy } from '../sources/codex-refresh';
import type { CredentialStore, CredentialStoreContext } from './capabilities';
import { claudeOwner, codexOwner } from '../portable-owner';
import { accountPlan } from './index-store';
import { readAccountFile } from './private-files';

export const credentialFileLimit = 256 * 1024;
const openAiClaims = 'https://api.openai.com/auth';

export interface CapturedCredential {
  content: Buffer;
  identity: string;
  portableOwner?: string;
  accessToken: string;
  workspaceId?: string;
  authState: Extract<AccountSummary['authState'], 'ok' | 'expired'>;
  planTier?: string;
  refreshedAt?: number;
  privateLabelValues?: readonly unknown[];
}

export interface CredentialFileSource {
  readonly provider: 'codex' | 'claude';
  readonly name: string;
  readonly tokenRefresh?: TokenRefreshStrategy;
  activePath(): string;
  switchPath(): Promise<string>;
  capture(now: number): Promise<CapturedCredential>;
  inspect(content: Buffer, now: number): CapturedCredential;
  inspectBackup(content: Buffer, now: number): CapturedCredential | undefined;
  credentialStore(context: CredentialStoreContext): Promise<CredentialStore>;
}

abstract class ProviderCredentialFile implements CredentialFileSource {
  abstract readonly provider: 'codex' | 'claude';
  abstract readonly name: string;
  abstract activePath(): string;
  abstract inspect(content: Buffer, now: number): CapturedCredential;
  abstract credentialStore(context: CredentialStoreContext): Promise<CredentialStore>;

  async switchPath(): Promise<string> {
    return this.activePath();
  }

  inspectBackup(content: Buffer, now: number): CapturedCredential | undefined {
    return this.inspect(content, now);
  }

  async capture(now: number): Promise<CapturedCredential> {
    const content = await readAccountFile(await this.switchPath(), credentialFileLimit);
    if (!content) throw new RuntimeError(`No ${this.name} credentials file was found.`);
    return this.inspect(content, now);
  }
}

export class CodexCredentialFile extends ProviderCredentialFile {
  readonly provider = 'codex';
  readonly name = PROVIDER_CATALOG.codex.name;

  constructor(private readonly profile = codexHome, readonly tokenRefresh: TokenRefreshStrategy = new CodexTokenRefresh()) { super(); }

  async credentialStore(context: CredentialStoreContext): Promise<CredentialStore> {
    return (context.codexStore ?? this).switchPath().then(() => 'file', () => 'unsupported-or-unreadable');
  }

  activePath(): string {
    return join(this.profile(), 'auth.json');
  }

  override async switchPath(): Promise<string> {
    const profile = this.profile();
    const config = await readAccountFile(join(profile, 'config.toml'), credentialFileLimit);
    if (config) {
      const { parse } = require('../vendor/smol-toml') as { parse: (input: string) => unknown };
      let storageMode: unknown;
      try {
        storageMode = object(parse(config.toString('utf8').replace(/^\uFEFF/, '')))?.cli_auth_credentials_store;
      } catch {
        throw new RuntimeError('The Codex configuration is malformed.');
      }
      if (storageMode !== undefined && storageMode !== 'file') {
        throw new RuntimeError('This account operation requires the file-based Codex credential store.');
      }
    }
    return join(profile, 'auth.json');
  }

  inspect(content: Buffer, now: number): CapturedCredential {
    return this.inspectSubscription(parseCredential(content, this.name), content, now);
  }

  override inspectBackup(content: Buffer, now: number): CapturedCredential | undefined {
    const body = parseCredential(content, this.name);
    if ((body?.auth_mode === 'apikey' || body?.auth_mode === undefined) &&
        body?.tokens == null && validBearer(body?.OPENAI_API_KEY)) return;
    return this.inspectSubscription(body, content, now);
  }

  private inspectSubscription(body: Record<string, unknown> | undefined, content: Buffer, now: number): CapturedCredential {
    const tokens = object(body?.tokens);
    const access = tokens?.access_token;
    const authMode = body?.auth_mode;
    if (!validBearer(access) || (authMode !== undefined && authMode !== 'chatgpt' && authMode !== 'chatgptAuthTokens' &&
        authMode !== 'chatgpt_auth_tokens')) {
      throw new RuntimeError('The credential must contain a Codex ChatGPT sign-in.');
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
    const portableOwner = workspace && accountClaims?.chatgpt_account_id === workspace
      ? codexOwner(workspace, user) : undefined;
    const recordedRefresh = typeof body?.last_refresh === 'string' ? Date.parse(body.last_refresh) : NaN;
    const latestAllowed = now + 60_000;
    const refreshedAt = recordedRefresh > 0 && recordedRefresh <= latestAllowed ? recordedRefresh : expireAt(accessClaims?.iat, 1000);
    return {
      ...captured(content, identity, access, expireAt(accessClaims?.exp, 1000), accountPlan(accountClaims?.chatgpt_plan_type), now),
      ...(workspace && { workspaceId: workspace }),
      ...(portableOwner && { portableOwner }),
      ...(refreshedAt !== undefined && refreshedAt > 0 && refreshedAt <= latestAllowed && { refreshedAt }),
      privateLabelValues: [access, tokens?.refresh_token, tokens?.id_token, workspace, user, owner],
    };
  }
}

export class ClaudeCredentialFile extends ProviderCredentialFile {
  readonly provider = 'claude';
  readonly name = PROVIDER_CATALOG.claude.name;

  constructor(private readonly profile = claudeHome) { super(); }

  async credentialStore({ platform, userHome, claudeProfile = this.profile() }: CredentialStoreContext): Promise<CredentialStore> {
    return useClaudeKeychain(claudeProfile, platform, userHome) ? 'keychain-unsupported' : 'file';
  }

  activePath(): string {
    const profile = this.profile();
    if (useClaudeKeychain(profile)) {
      // The default macOS profile can have a stale file alongside its active Keychain entry.
      throw new RuntimeError('The default Claude Code macOS profile requires Keychain support.');
    }
    return join(profile, '.credentials.json');
  }

  inspect(content: Buffer, now: number): CapturedCredential {
    const body = parseCredential(content, this.name);
    const oauth = object(body?.claudeAiOauth);
    const access = oauth?.accessToken;
    if (!validBearer(access)) throw new RuntimeError('The credential must contain a Claude Code subscription sign-in.');
    const identity = json(['credential', validBearer(oauth?.refreshToken) ? oauth.refreshToken : access]);
    const portableOwner = claudeOwner(oauth?.account_uuid ?? oauth?.accountUuid);
    return { ...(portableOwner && { portableOwner }), ...captured(content, identity, access, expireAt(oauth?.expiresAt, 1), accountPlan(oauth?.subscriptionType), now),
      privateLabelValues: [access, oauth?.refreshToken] };
  }
}

function parseCredential(content: Buffer, name: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(content.toString('utf8').replace(/^\uFEFF/, '')));
  } catch {
    throw new RuntimeError(`${name} credentials are malformed.`);
  }
}

export function localIdentifier(value: unknown): string | undefined {
  if (typeof value === 'string' && /^[a-z\d_.:@|-]{1,256}$/i.test(value)) return value;
}

function expireAt(value: unknown, scale: number): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && Number.isSafeInteger(value * scale)) {
    return value * scale;
  }
}

function captured(content: Buffer, identity: string, accessToken: string, expiry: number | undefined,
  planTier: string | undefined, now: number): CapturedCredential {
  return { content, identity, accessToken, authState: expiry !== undefined && expiry <= now ? 'expired' : 'ok', ...(planTier && { planTier }) };
}
