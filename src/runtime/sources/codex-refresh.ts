import { json, object } from '../files';
import { usageResponseLimit, usageRequestTimeoutMs, validBearer } from '../quotas/provider-usage';
import { codexTokenClaims } from './codex-auth';

const issuer = 'https://auth.openai.com';
const codexClientId = 'app_EMoamEEZ73f0CkXaXp7hrann';
const refreshWindowMs = 5 * 60_000;
const authClaimName = 'https://api.openai.com/auth';

interface RefreshCandidate {
  body: Record<string, unknown>;
  tokens: Record<string, unknown>;
  identity: { workspace: string; user: string };
  refreshToken: string;
  expiresAt: number;
}

export interface TokenRefreshStrategy {
  candidate(content: Buffer, now: number): RefreshCandidate | undefined;
  usesRefreshToken(content: Buffer, token: string): boolean;
  exchange(candidate: RefreshCandidate, clock: () => number): Promise<Buffer | undefined>;
}

export class CodexTokenRefresh implements TokenRefreshStrategy {
  constructor(private readonly request: typeof fetch = (url, options) => fetch(url, options)) {}

  usesRefreshToken(content: Buffer, token: string): boolean {
    const body = object(JSON.parse(content.toString('utf8').replace(/^\uFEFF/, '')));
    return object(body?.tokens)?.refresh_token === token;
  }

  candidate(content: Buffer, now: number): RefreshCandidate | undefined {
    const body = object(JSON.parse(content.toString('utf8').replace(/^\uFEFF/, '')));
    const tokens = object(body?.tokens);
    const provenance = object(tokens?.oauth_provenance);
    if (body?.auth_mode !== 'chatgpt' || !tokens || provenance?.issuer !== issuer || provenance.client_id !== codexClientId ||
        !validBearer(tokens.refresh_token)) return;
    const access = codexTokenClaims(tokens.access_token);
    const expiresAt = access?.exp;
    const identity = stableIdentity(tokens.id_token);
    if (!identity || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) ||
        expiresAt <= 0 || expiresAt * 1000 > now + refreshWindowMs ||
        (tokens.account_id !== undefined && tokens.account_id !== identity.workspace)) return;
    return { body, tokens, identity, refreshToken: tokens.refresh_token, expiresAt };
  }

  async exchange(candidate: RefreshCandidate, clock: () => number): Promise<Buffer | undefined> {
    try {
      const response = await this.request(`${issuer}/oauth/token`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(usageRequestTimeoutMs),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', client_id: codexClientId, refresh_token: candidate.refreshToken }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      const reader = response.body?.getReader();
      if (!reader) return;
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > usageResponseLimit) return;
          chunks.push(value);
        }
      } finally {
        void reader.cancel().catch(() => undefined);
      }
      const result = object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      const access = result?.access_token;
      const id = result?.id_token;
      const nextRefresh = result?.refresh_token;
      if (!validBearer(access) || !validBearer(id) || !validBearer(nextRefresh) || nextRefresh === candidate.refreshToken) return;
      const identity = stableIdentity(id);
      const accessClaims = codexTokenClaims(access);
      const accessAuth = object(accessClaims?.[authClaimName]);
      const expiresAt = accessClaims?.exp;
      const now = clock();
      if (identity?.workspace !== candidate.identity.workspace || identity?.user !== candidate.identity.user ||
          (accessAuth?.chatgpt_account_id !== undefined && accessAuth.chatgpt_account_id !== identity.workspace) ||
          (accessAuth?.chatgpt_user_id !== undefined && accessAuth.chatgpt_user_id !== identity.user) ||
          typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) ||
          expiresAt <= candidate.expiresAt || expiresAt * 1000 <= now + refreshWindowMs) return;
      return Buffer.from(json({ ...candidate.body, last_refresh: new Date(now).toISOString(),
        tokens: { ...candidate.tokens, id_token: id, access_token: access, refresh_token: nextRefresh } }));
    } catch {
      // The response can contain credential material. Leave it out of logs and errors.
    }
  }
}

function stableIdentity(token: unknown) {
  const claims = object(codexTokenClaims(token)?.[authClaimName]);
  const workspace = claims?.chatgpt_account_id;
  const user = claims?.chatgpt_user_id ?? claims?.user_id;
  if (typeof workspace === 'string' && workspace && typeof user === 'string' && user) return { workspace, user };
}
