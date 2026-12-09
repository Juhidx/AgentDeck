import { AntigravityQuotaPool, isAntigravityQuotaPool, QuotaProvider } from './providers.js';
export { isAntigravityQuotaPool, quotaPoolName } from './providers.js';
export type { AntigravityQuotaPool, QuotaProvider } from './providers.js';

export function isQuotaAccountId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z\d_-]{1,100}$/.test(value);
}

export interface QuotaWindow {
  kind: 'primary' | 'secondary';
  usedPercent: number;
  durationMinutes: number | null;
  resetsAt: string | null;
  pool?: AntigravityQuotaPool;
}

export const lowQuotaThresholds = [20, 5] as const;

export type QuotaPercentMode = 'used' | 'left';

const quotaReadCodes = new Set(['EACCES', 'EBUSY', 'EIO', 'EISDIR', 'ELOOP', 'EMFILE', 'ENFILE', 'ENOSPC', 'ENOTDIR',
  'EPERM', 'EROFS', 'ETIMEDOUT']);

export function quotaReadErrorCode(value: unknown): string | undefined {
  if (typeof value === 'string' && quotaReadCodes.has(value)) return value;
}

type QuotaReadFailure<Status extends string> =
  { status: 'unreadable'; code?: string; disabled?: true } | { status: Status; disabled?: true };

export function displayedQuotaPercent(usedPercent: number, mode: QuotaPercentMode): number {
  const used = Math.round(usedPercent);
  return mode === 'used' ? used : Math.max(0, 100 - used);
}

export function quotaWarning(usedPercent: number): string | undefined {
  const remaining = 100 - usedPercent;
  if (remaining <= 0) return 'Limit reached';
  if (remaining <= lowQuotaThresholds[1]) return 'Critically low quota';
  if (remaining <= lowQuotaThresholds[0]) return 'Low quota';
}

export function quotaSeriesKey(window: Pick<QuotaWindow, 'kind' | 'pool'>): string {
  return window.pool ? `${window.pool}:${window.kind}` : window.kind;
}

export type QuotaResetWindow = 'five-hour' | 'weekly';

export function resetWindow(durationMinutes: number | null): QuotaResetWindow | undefined {
  if (durationMinutes === 300) return 'five-hour';
  if (durationMinutes === 10_080) return 'weekly';
}

export function quotaWindowName(window: QuotaResetWindow): string {
  return window === 'five-hour' ? '5-hour' : 'Weekly';
}

export type UsageResetGrantKind = 'full' | 'five-hour' | 'weekly' | 'fable' | 'other';

export interface UsageResetGrant {
  kind: UsageResetGrantKind;
  expiresAt: string | null;
  count: number;
}

export function availableResetGrants(grants: readonly UsageResetGrant[], now: number): UsageResetGrant[] {
  const expiration = (grant: UsageResetGrant) => grant.expiresAt === null ? Infinity : Date.parse(grant.expiresAt);
  return grants.filter(grant => expiration(grant) > now)
    .sort((first, second) => expiration(first) - expiration(second) || 0);
}

export type CodexQuotaSnapshot =
  | { provider: 'codex'; status: 'available'; observedAt: string; windows: QuotaWindow[];
    context?: CodexContextSnapshot; resetGrants?: UsageResetGrant[] }
  | ({ provider: 'codex' } & QuotaReadFailure<'no-data' | 'unavailable' | 'auth-required'>);

export interface ContextModelDetails {
  model?: string;
  reasoningEffort?: string;
}

export function contextModelLabel({ model, reasoningEffort }: ContextModelDetails): string {
  return [model, reasoningEffort && `${reasoningEffort} effort`].filter(Boolean).join(' · ');
}

export function contextTokenDetails(capacityTokens: number | null, usedTokens: number | undefined): string | undefined {
  if (capacityTokens === null || !Number.isSafeInteger(capacityTokens) || capacityTokens <= 0) return;
  const capacity = capacityTokens.toLocaleString();
  if (usedTokens === undefined || !Number.isSafeInteger(usedTokens) || usedTokens < 0) return `${capacity} token context window`;
  const left = Math.max(0, capacityTokens - usedTokens).toLocaleString();
  return `${usedTokens.toLocaleString()} / ${capacity} tokens used · ${left} left in model window`;
}

export interface CodexConversationContext extends ContextModelDetails {
  sessionId: string;
  observedAt: string;
  usedTokens: number;
  capacityTokens: number;
  usedPercent: number;
}

export interface CodexContextSnapshot {
  active: CodexConversationContext;
  conversations: CodexConversationContext[];
}

export interface ClaudeContextReading extends ContextModelDetails {
  sessionId?: string;
  observedAt?: string;
  usedPercent: number;
  capacityTokens: number | null;
  usedTokens?: number;
}

export type ClaudeQuotaSnapshot =
  | { provider: 'claude'; status: 'available'; observedAt: string; windows: QuotaWindow[];
    context?: ClaudeContextReading; resetGrants?: UsageResetGrant[] }
  | ({ provider: 'claude' } & QuotaReadFailure<'no-data' | 'unavailable' | 'auth-required'>);

export type CopilotQuotaSnapshot =
  | {
    provider: 'copilot';
    status: 'available';
    observedAt: string;
    windows: [QuotaWindow];
    premium: { used: number | null; limit: number; unit: 'requests' | 'credits'; resetDate?: string };
  }
  | ({ provider: 'copilot' } & QuotaReadFailure<'auth-required' | 'unavailable'>);

export interface AntigravityQuotaWindow extends QuotaWindow {
  pool: AntigravityQuotaPool;
}

export interface AntigravityConversationContext extends Omit<CodexConversationContext, 'capacityTokens' | 'usedPercent'> {
  capacityTokens: number | null;
  usedPercent: number | null;
}

export interface AntigravityContextSnapshot {
  active: AntigravityConversationContext;
  conversations: AntigravityConversationContext[];
}

export type AntigravityQuotaSnapshot =
  | { provider: 'antigravity'; status: 'available'; observedAt: string; windows: AntigravityQuotaWindow[];
    context?: AntigravityContextSnapshot; source?: 'cli' }
  | ({ provider: 'antigravity' } & QuotaReadFailure<'unavailable'>);

export type UsageQuotaSnapshot = CodexQuotaSnapshot | ClaudeQuotaSnapshot | CopilotQuotaSnapshot | AntigravityQuotaSnapshot;
export type QuotaProviderSnapshot<P extends QuotaProvider> = Extract<UsageQuotaSnapshot, { provider: P }>;
export type QuotaSnapshots = { [P in QuotaProvider]: QuotaProviderSnapshot<P> };

export interface AccountQuotaCardSnapshot {
  schemaVersion: 1;
  provider: 'codex' | 'claude' | 'antigravity';
  accountId: string;
  accountLabel: string;
  isActive: boolean;
  planTier?: string;
  profileHash: string;
  status: (CodexQuotaSnapshot | ClaudeQuotaSnapshot | AntigravityQuotaSnapshot)['status'];
  source: 'oauth-api' | 'local-hub' | 'cached-inactive';
  windows: QuotaWindow[];
  observedAt?: string;
  resetGrants?: UsageResetGrant[];
  hint?: string;
  code?: string;
}

export function activeQuotaAccount(accounts: readonly AccountQuotaCardSnapshot[], provider: QuotaProvider) {
  return accounts.find(card => card.provider === provider && card.isActive && card.status === 'available' &&
    card.source !== 'cached-inactive' && card.windows.length > 0);
}

export function localQuotaWindows<W extends QuotaWindow>(windows: readonly W[], active: AccountQuotaCardSnapshot | undefined,
  now: number): readonly W[] {
  if (!active) return windows;
  // An expired saved window cannot cover a fresh local cycle.
  return windows.filter(window => !active.windows.some(saved => saved.kind === window.kind && saved.pool === window.pool &&
    saved.durationMinutes === window.durationMinutes &&
    !(Date.parse(saved.resetsAt ?? '') <= now && Date.parse(window.resetsAt ?? '') > now)));
}

export type ProfileQuotaCardSnapshot = UsageQuotaSnapshot & {
  schemaVersion: 1;
  accountId: 'default';
  accountLabel: string;
  isActive: true;
};

export interface QuotaRefreshResult {
  profiles: QuotaSnapshots;
  accounts: AccountQuotaCardSnapshot[];
}

export type QuotaRefreshTarget =
  | { provider: QuotaProvider; accountId?: never }
  | { provider: AccountQuotaCardSnapshot['provider']; accountId: string };

export function quotaRefreshKey({ provider, accountId }: QuotaRefreshTarget): string {
  return accountId === undefined ? provider : `${provider}:${accountId}`;
}

export interface QuotaSample {
  kind: QuotaWindow['kind'];
  durationMinutes: number;
  resetsAt: number;
  observedAt: number;
  usedPercent: number;
  pool?: AntigravityQuotaPool;
}

export interface QuotaPace {
  elapsedPercent: number;
  burnRatePerHour?: number;
  forecast?: { kind: 'stable' } | { kind: 'lasts' } | { kind: 'runs-out'; minutes: number };
}

export function quotaPaceDetails(pace: QuotaPace): string {
  const elapsed = `${Math.round(pace.elapsedPercent)}% of the window elapsed`;
  if (!pace.forecast) return elapsed;
  if (pace.forecast.kind === 'stable') return `${elapsed} · Stable at current pace`;
  const rate = `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(pace.burnRatePerHour ?? 0)}%/hr`;
  if (pace.forecast.kind === 'lasts') return `${elapsed} · ${rate} · At this pace it lasts until the reset`;
  const minutes = Math.ceil(pace.forecast.minutes);
  const time = minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${elapsed} · ${rate} · At this pace it ${minutes === 0 ? 'has run out' : `runs out in ${time}`}`;
}

const minuteMs = 60_000;
export const resetJitterMs = 3000;

export function quotaResetTiming(resetsAt: string | null, now: number) {
  const timestamp = Date.parse(resetsAt ?? '');
  if (!Number.isFinite(timestamp)) return;
  const localTime = new Date(timestamp).toLocaleString();
  const remaining = timestamp - now;
  if (remaining <= 0) return { due: true, summary: 'Scheduled reset was', localTime };
  const minutes = Math.floor(remaining / minuteMs);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const timeLeft = days ? `${days}d ${hours}h` :
    hours ? `${hours}h ${minutes % 60}m` : minutes ? `${minutes}m` : '<1m';
  return { due: false, summary: `Resets in ${timeLeft}`, localTime };
}

export function quotaResetBucket(resetsAt: number): number {
  return Math.floor(resetsAt / minuteMs);
}

export function sameQuotaReset(left: number, right: number): boolean {
  return quotaResetBucket(left) === quotaResetBucket(right) || Math.abs(left - right) <= resetJitterMs;
}

export function quotaSample(window: QuotaWindow, observedAt: string): QuotaSample | undefined {
  return parseQuotaSample({ ...window, resetsAt: Date.parse(window.resetsAt ?? ''), observedAt: Date.parse(observedAt) });
}

export function parseQuotaSample(value: Record<string, unknown>): QuotaSample | undefined {
  const { kind, durationMinutes, resetsAt, observedAt, usedPercent, pool } = value;
  if ((kind !== 'primary' && kind !== 'secondary') || typeof durationMinutes !== 'number' || typeof resetsAt !== 'number' ||
      typeof observedAt !== 'number' || typeof usedPercent !== 'number' || !Number.isFinite(resetsAt) || !Number.isFinite(observedAt) ||
      !Number.isFinite(durationMinutes) || durationMinutes <= 0 || observedAt < resetsAt - durationMinutes * minuteMs || observedAt >= resetsAt ||
      !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100 ||
      (pool !== undefined && !isAntigravityQuotaPool(pool))) return;
  return { kind, durationMinutes, usedPercent, resetsAt, observedAt, ...(pool && { pool }) };
}

export function calculateQuotaPace(window: QuotaWindow, observedAt: string, history: readonly QuotaSample[], now = Date.now()): QuotaPace | undefined {
  const current = quotaSample(window, observedAt);
  if (!current || !Number.isFinite(now) || now < current.observedAt || now >= current.resetsAt) return;
  const start = current.resetsAt - current.durationMinutes * minuteMs;
  const elapsedPercent = Math.min(100, Math.max(0, (now - start) / (current.resetsAt - start) * 100));
  const weekly = current.durationMinutes === 10_080;
  if (now - current.observedAt > (weekly ? 30 : 15) * minuteMs) return { elapsedPercent };
  const sameSeries = history.filter(sample => sample.kind === current.kind && sample.pool === current.pool &&
    sample.durationMinutes === current.durationMinutes && Math.abs(sample.resetsAt - current.resetsAt) <= resetJitterMs &&
    sample.observedAt >= start && sample.observedAt < current.observedAt).sort((a, b) => a.observedAt - b.observedAt);
  let first = sameSeries[0];
  let previous = first;
  const resetDropThreshold = 0.5;
  for (const sample of [...sameSeries.slice(1), current]) {
    if (previous && sample.usedPercent + resetDropThreshold < previous.usedPercent) first = sample;
    previous = sample;
  }
  const minimumSpan = weekly && elapsedPercent < 5 ? 60 : 5;
  if (!first || current.observedAt - first.observedAt < minimumSpan * minuteMs) return { elapsedPercent };

  const burnRatePerHour = (current.usedPercent - first.usedPercent) * (60 * minuteMs) / (current.observedAt - first.observedAt);
  if (!Number.isFinite(burnRatePerHour) || burnRatePerHour > 100) return { elapsedPercent };
  if (burnRatePerHour <= 0) return { elapsedPercent, burnRatePerHour, forecast: { kind: 'stable' } };
  const minutesFromObservation = (100 - current.usedPercent) / burnRatePerHour * 60;
  const minutesUntilResetFromObservation = (current.resetsAt - current.observedAt) / minuteMs;
  const minutesRemaining = Math.max(0, minutesFromObservation - (now - current.observedAt) / minuteMs);
  const forecast = minutesFromObservation < minutesUntilResetFromObservation
    ? { kind: 'runs-out' as const, minutes: minutesRemaining }
    : { kind: 'lasts' as const };
  return { elapsedPercent, burnRatePerHour, forecast };
}

export function summarizeQuotaWindows(windows: QuotaWindow[], now = Date.now()): {
  usedPercent: number | null;
  nextResetAt: number | null;
} {
  let usedPercent: number | null = null;
  let nextResetAt: number | null = null;
  for (const window of windows) {
    if (window.resetsAt) {
      const reset = Date.parse(window.resetsAt);
      if (reset <= now) continue;
      if (Number.isFinite(reset) && (nextResetAt === null || reset < nextResetAt)) nextResetAt = reset;
    }
    usedPercent = Math.max(usedPercent ?? 0, window.usedPercent);
  }
  return { usedPercent, nextResetAt };
}
