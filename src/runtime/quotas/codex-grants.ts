import { join } from 'node:path';
import { CodexQuotaSnapshot, UsageResetGrant } from '../../shared/quotas';
import { hash, json, object } from '../files';
import { agentDeckHome, codexHome } from '../paths';
import { sharedCodexQuotas } from '../quota-cache';
import { defaultQuotaAccount, quotaSnapshotPath } from '../quota-scope';
import { availableGrants, cachedGrants, fetchUsage, readProviderJson, usageGrant, usageRequestTimeoutMs, usageRetryAt, usageTimestamp, validBearer } from './provider-usage';
import { SharedQuotaCache } from './shared-cache';

const grantEndpoint = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
const noGrants: CodexQuotaSnapshot = { provider: 'codex', status: 'no-data' };

interface CodexGrantOptions {
  enabled?: () => boolean;
  request?: typeof fetch;
  clock?: () => number;
  home?: string;
  profile?: string;
}

export class CodexQuotaCollector {
  constructor(private readonly options: CodexGrantOptions = {}) {}

  async collect(force = false): Promise<CodexQuotaSnapshot> {
    const [local, remote] = await Promise.all([sharedCodexQuotas(force), this.readGrants(force)]);
    if (remote.status !== 'available' || !remote.resetGrants?.length || !this.enabled()) return local;
    if (local.status !== 'available') return remote;
    return { ...local, resetGrants: remote.resetGrants };
  }

  async readGrants(force = false): Promise<CodexQuotaSnapshot> {
    const { request = fetch, clock = Date.now,
      home = agentDeckHome(), profile = codexHome() } = this.options;
    if (!this.enabled()) return noGrants;
    const signIn = await readCodexSignIn(profile, clock());
    if (!this.enabled() || !signIn) return noGrants;

    const scope = hash(json([home, signIn.token, signIn.accountId]));
    const file = quotaSnapshotPath(home, 'codex', json([profile, 'reset-grants']), defaultQuotaAccount);
    const cache = new SharedQuotaCache(file, parseCachedCodexGrants, { busySnapshot: noGrants, clock, waitMs: usageRequestTimeoutMs + 500 });
    const snapshot = await cache.load(force ? 60_000 : 300_000, async () => {
      if (!this.enabled()) return;
      const result = await fetchUsage(grantEndpoint, signIn.headers, request);
      if (!this.enabled()) return;
      const now = clock();
      const retryAt = usageRetryAt(result, now);
      if (result.status !== 200) return { snapshot: noGrants, ...(retryAt && { retryAt }) };
      return { snapshot: codexGrantSnapshot(normalizeCodexGrants(result.data, now), new Date(now).toISOString()) };
    }, scope);
    if (snapshot.status !== 'available' || !this.enabled()) return noGrants;
    return codexGrantSnapshot(availableGrants(snapshot.resetGrants ?? [], clock()), snapshot.observedAt);
  }

  private enabled(): boolean {
    return this.options.enabled?.() ?? (process.env.AGENTDECK_CODEX_RESET_GRANTS === '1');
  }
}

async function readCodexSignIn(profile: string, now: number) {
  const auth = object(await readProviderJson(join(profile, 'auth.json')));
  const tokens = object(auth?.tokens);
  const token = tokens?.access_token;
  if (auth?.auth_mode === 'apikey' || !validBearer(token)) return;
  const claims = jwtClaims(token);
  if (typeof claims?.exp === 'number' && claims.exp * 1000 <= now) return;
  const claimName = 'https://api.openai.com/auth';
  const authClaim = object(claims?.[claimName]);
  const candidate = tokens?.account_id ?? authClaim?.chatgpt_account_id;
  const accountId = typeof candidate === 'string' && /^[a-z\d_-]{1,128}$/i.test(candidate) ? candidate : undefined;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (accountId) headers['ChatGPT-Account-Id'] = accountId;
  return { token, accountId, headers };
}

function jwtClaims(token: string): Record<string, unknown> | undefined {
  const payload = token.split('.')[1];
  if (!payload) return;
  try {
    return object(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
  } catch {
    // Opaque access tokens can still be validated by the provider.
  }
}

export function normalizeCodexGrants(payload: unknown, now = Date.now()): UsageResetGrant[] {
  const credits = object(payload)?.credits;
  if (!Array.isArray(credits)) return [];
  const seen = new Set<string>();
  const grants = credits.flatMap(entry => {
    const credit = object(entry);
    if (credit?.status !== 'available') return [];
    if (typeof credit.id === 'string') {
      if (seen.has(credit.id)) return [];
      seen.add(credit.id);
    }
    const starts = usageTimestamp(credit.granted_at);
    if (starts && Date.parse(starts) > now) return [];
    const grant = usageGrant(credit.reset_type === 'codex_rate_limits' ? 'full' : 'other', credit.expires_at, 1);
    return grant ? [grant] : [];
  });
  return availableGrants(grants, now);
}

function codexGrantSnapshot(grants: UsageResetGrant[], observedAt: string): CodexQuotaSnapshot {
  return grants.length > 0 ? { provider: 'codex', status: 'available', observedAt, windows: [], resetGrants: grants } : noGrants;
}

function parseCachedCodexGrants(input: unknown): CodexQuotaSnapshot | undefined {
  const value = object(input);
  if (value?.provider !== 'codex') return;
  if (value.status === 'no-data') return noGrants;
  const observedAt = usageTimestamp(value.observedAt);
  if (value.status === 'available' && observedAt) return codexGrantSnapshot(cachedGrants(value.resetGrants), observedAt);
}
