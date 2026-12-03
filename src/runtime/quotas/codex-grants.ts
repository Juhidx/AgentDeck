import { join } from 'node:path';
import { CodexQuotaSnapshot, QuotaWindow, UsageResetGrant } from '../../shared/quotas';
import { hash, json, object } from '../files';
import { agentDeckHome, codexHome } from '../paths';
import { parseCodexSnapshot, sharedCodexQuotas } from '../quota-cache';
import { defaultQuotaAccount, quotaSnapshotPath } from '../quota-scope';
import { codexTokenClaims } from '../sources/codex-auth';
import { validBearer } from '../../shared/validation';
import { providerRequestTimeoutMs } from '../http';
import { QuotaCollector, QuotaCollectionOptions } from './base';
import { readProviderJson } from '../quota-credentials';
import { availableGrants, cachedGrants, fetchUsage, usageGrant, usageRetryAt, usageTimestamp } from './provider-usage';
import { ReadQuotaCredential, SavedQuotaReader, SavedQuotaReading, SavedQuotaRefresh } from './saved-accounts';
import { SharedQuotaCache } from './shared-cache';

const grantEndpoint = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
const usageEndpoint = 'https://chatgpt.com/backend-api/wham/usage';
const noGrants: CodexQuotaSnapshot = { provider: 'codex', status: 'no-data' };
const codexAuthRequired: CodexQuotaSnapshot = { provider: 'codex', status: 'auth-required' };
const codexUnavailable: CodexQuotaSnapshot = { provider: 'codex', status: 'unavailable' };

interface CodexGrantOptions extends QuotaCollectionOptions {
  enabled?: () => boolean;
  request?: typeof fetch;
  profile?: string;
}

export class CodexQuotaCollector extends QuotaCollector<'codex'> implements SavedQuotaReader {
  readonly provider = 'codex';

  constructor(private readonly options: CodexGrantOptions = {}) { super(options); }

  override async collect(force = false, savedActive?: SavedQuotaRefresh['active']): Promise<CodexQuotaSnapshot> {
    const [local, remote] = await Promise.all([
      sharedCodexQuotas(force, defaultQuotaAccount, this.options),
      this.readProfileGrants(force, savedActive),
    ]);
    if (remote.status !== 'available' || !remote.resetGrants?.length || !this.enabled()) return local;
    if (local.status !== 'available') return remote;
    return { ...local, resetGrants: remote.resetGrants };
  }

  override historyProfile(): string { return this.options.profile ?? codexHome(); }

  private async readProfileGrants(force: boolean, savedActive?: SavedQuotaRefresh['active']): Promise<CodexQuotaSnapshot> {
    if (!this.enabled()) return noGrants;
    const active = await savedActive;
    if (!active) return this.readGrants(force);
    return active.observedAt && active.resetGrants ? codexGrantSnapshot(active.resetGrants, active.observedAt) : noGrants;
  }

  async readGrants(force = false): Promise<CodexQuotaSnapshot> {
    const { clock = Date.now, profile = codexHome() } = this.options;
    if (!this.enabled()) return noGrants;
    const signIn = await readCodexSignIn(profile, clock());
    return signIn ? this.fetchGrants(signIn, force, defaultQuotaAccount) : noGrants;
  }

  async readSaved(accountId: string, readCredential: ReadQuotaCredential, force: boolean): Promise<SavedQuotaReading> {
    const { request = fetch, clock = Date.now, home = agentDeckHome(), profile = codexHome() } = this.options;
    const source = 'oauth-api';
    const credential = await readCredential();
    if (!credential || credential.authState === 'expired') {
      return { snapshot: codexAuthRequired, source, hint: 'Sign in and import this Codex account again.' };
    }
    const signIn = codexSignIn(credential.accessToken, credential.workspaceId);
    const file = quotaSnapshotPath(home, this.provider, json([profile, 'oauth-usage']), accountId);
    const cache = new SharedQuotaCache(file, parseCodexSnapshot, {
      busySnapshot: codexUnavailable, clock, waitMs: providerRequestTimeoutMs + 500,
    });
    const scope = hash(json([home, signIn.token, signIn.workspaceId]));
    const snapshot = await cache.load(force ? 60_000 : 300_000, async () => {
      const response = await fetchUsage(usageEndpoint, signIn.headers, request);
      const now = clock();
      if (response.status === 401 || response.status === 403) return { snapshot: codexAuthRequired };
      if (response.status !== 200) {
        const retryAt = usageRetryAt(response, now);
        return { snapshot: codexUnavailable, ...(retryAt && { retryAt }) };
      }
      const body = object(response.data);
      if (signIn.workspaceId && typeof body?.account_id === 'string' && body.account_id !== signIn.workspaceId) {
        return { snapshot: codexUnavailable };
      }
      return { snapshot: normalizeCodexUsage(body, now) };
    }, scope);
    if (snapshot.status === 'auth-required') return { snapshot, source, hint: 'Sign in and import this Codex account again.' };
    if (snapshot.status !== 'available' || !this.enabled()) return { snapshot, source };
    const grants = await this.fetchGrants(signIn, force, accountId);
    return { snapshot: grants.status === 'available' && grants.resetGrants ? { ...snapshot, resetGrants: grants.resetGrants } : snapshot, source };
  }

  private async fetchGrants(signIn: CodexSignIn, force: boolean, accountId: string): Promise<CodexQuotaSnapshot> {
    const { request = fetch, clock = Date.now, home = agentDeckHome(), profile = codexHome() } = this.options;
    if (!this.enabled()) return noGrants;

    const scope = hash(json([home, signIn.token, signIn.workspaceId]));
    const file = quotaSnapshotPath(home, 'codex', json([profile, 'reset-grants']), accountId);
    const cache = new SharedQuotaCache(file, parseCachedCodexGrants, { busySnapshot: noGrants, clock, waitMs: providerRequestTimeoutMs + 500 });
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

interface CodexSignIn {
  token: string;
  workspaceId?: string;
  headers: Record<string, string>;
}

async function readCodexSignIn(profile: string, now: number): Promise<CodexSignIn | undefined> {
  const auth = object(await readProviderJson(join(profile, 'auth.json')));
  const tokens = object(auth?.tokens);
  const token = tokens?.access_token;
  if (auth?.auth_mode === 'apikey' || !validBearer(token)) return;
  const claims = codexTokenClaims(token);
  if (typeof claims?.exp === 'number' && claims.exp * 1000 <= now) return;
  const claimName = 'https://api.openai.com/auth';
  const authClaim = object(claims?.[claimName]);
  return codexSignIn(token, tokens?.account_id ?? authClaim?.chatgpt_account_id);
}

function codexSignIn(token: string, candidate: unknown): CodexSignIn {
  const workspaceId = typeof candidate === 'string' && /^[a-z\d_-]{1,128}$/i.test(candidate) ? candidate : undefined;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (workspaceId) headers['ChatGPT-Account-Id'] = workspaceId;
  return { token, headers, ...(workspaceId && { workspaceId }) };
}

function normalizeCodexUsage(body: Record<string, unknown> | undefined, now: number): CodexQuotaSnapshot {
  const limits = object(body?.rate_limit);
  const windows: QuotaWindow[] = [];
  for (const kind of ['primary', 'secondary'] as const) {
    const limit = object(limits?.[`${kind}_window`]);
    const usedPercent = limit?.used_percent;
    if (typeof usedPercent !== 'number' || !(usedPercent >= 0 && usedPercent <= 100)) continue;
    const seconds = limit?.limit_window_seconds;
    const durationMinutes = typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0 ? seconds / 60 : null;
    windows.push({ kind, usedPercent, durationMinutes, resetsAt: usageTimestamp(limit?.reset_at) ?? null });
  }
  return windows.length ? { provider: 'codex', status: 'available', observedAt: new Date(now).toISOString(), windows } : noGrants;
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
