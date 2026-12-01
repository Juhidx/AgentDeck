export interface QuotaWindow {
  kind: 'primary' | 'secondary';
  usedPercent: number;
  durationMinutes: number | null;
  resetsAt: string | null;
}

export type QuotaResetWindow = 'five-hour' | 'weekly';

export function resetWindow(durationMinutes: number | null): QuotaResetWindow | undefined {
  if (durationMinutes === 300) return 'five-hour';
  if (durationMinutes === 10_080) return 'weekly';
}

export function quotaWindowName(window: QuotaResetWindow): string {
  return window === 'five-hour' ? '5-hour' : 'Weekly';
}

export type CodexQuotaSnapshot =
  | { provider: 'codex'; status: 'available'; observedAt: string; windows: QuotaWindow[]; context?: CodexContextSnapshot }
  | { provider: 'codex'; status: 'no-data' | 'unreadable' };

export interface CodexConversationContext {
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

export interface ClaudeContextReading {
  usedPercent: number;
  capacityTokens: number | null;
}

export type ClaudeQuotaSnapshot =
  | { provider: 'claude'; status: 'available'; observedAt: string; windows: QuotaWindow[]; context?: ClaudeContextReading }
  | { provider: 'claude'; status: 'no-data' | 'unreadable' };

export type CopilotQuotaSnapshot =
  | {
    provider: 'copilot';
    status: 'available';
    observedAt: string;
    windows: [QuotaWindow];
    premium: { used: number | null; limit: number; unit: 'requests' | 'credits'; resetDate?: string };
  }
  | { provider: 'copilot'; status: 'auth-required' | 'unavailable' | 'unreadable'; disabled?: true };

export type AntigravityQuotaPool = 'gemini' | 'claude-gpt';

export interface AntigravityQuotaWindow extends QuotaWindow {
  pool: AntigravityQuotaPool;
}

export type AntigravityQuotaSnapshot =
  | { provider: 'antigravity'; status: 'available'; observedAt: string; windows: AntigravityQuotaWindow[] }
  | { provider: 'antigravity'; status: 'unavailable' | 'unreadable'; disabled?: true };

export type UsageQuotaSnapshot = CodexQuotaSnapshot | ClaudeQuotaSnapshot | CopilotQuotaSnapshot | AntigravityQuotaSnapshot;
export type QuotaProvider = UsageQuotaSnapshot['provider'];
export type QuotaProviderSnapshot<P extends QuotaProvider> = Extract<UsageQuotaSnapshot, { provider: P }>;
export type QuotaSnapshots = { [P in QuotaProvider]: QuotaProviderSnapshot<P> };

export const quotaProviderNames = {
  codex: 'Codex', claude: 'Claude', copilot: 'Copilot', antigravity: 'Antigravity',
} satisfies Record<QuotaProvider, string>;

export interface QuotaSample {
  kind: QuotaWindow['kind'];
  durationMinutes: number;
  resetsAt: number;
  observedAt: number;
  usedPercent: number;
}

export interface QuotaPace {
  elapsedPercent: number;
  burnRatePerHour?: number;
  forecast?: { kind: 'stable' | 'lasts' } | { kind: 'runs-out'; minutes: number };
}

const minuteMs = 60_000;
export const resetJitterMs = 3000;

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
  const { kind, durationMinutes, resetsAt, observedAt, usedPercent } = value;
  if ((kind !== 'primary' && kind !== 'secondary') || typeof durationMinutes !== 'number' || typeof resetsAt !== 'number' ||
      typeof observedAt !== 'number' || typeof usedPercent !== 'number' || !Number.isFinite(resetsAt) || !Number.isFinite(observedAt) ||
      !Number.isFinite(durationMinutes) || durationMinutes <= 0 || observedAt < resetsAt - durationMinutes * minuteMs || observedAt >= resetsAt ||
      !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return;
  return { kind, durationMinutes, usedPercent, resetsAt, observedAt };
}

export function calculateQuotaPace(window: QuotaWindow, observedAt: string, history: readonly QuotaSample[], now = Date.now()): QuotaPace | undefined {
  const current = quotaSample(window, observedAt);
  if (!current || !Number.isFinite(now) || now >= current.resetsAt) return;
  const start = current.resetsAt - current.durationMinutes * minuteMs;
  const elapsedPercent = Math.min(100, Math.max(0, (now - start) / (current.resetsAt - start) * 100));
  const first = history.reduce<QuotaSample | undefined>((earliest, sample) => {
    if (sample.kind !== current.kind || sample.durationMinutes !== current.durationMinutes ||
        Math.abs(sample.resetsAt - current.resetsAt) > resetJitterMs || sample.observedAt < start ||
        sample.observedAt >= current.observedAt || (earliest && earliest.observedAt <= sample.observedAt)) return earliest;
    return sample;
  }, undefined);
  if (!first || current.observedAt - first.observedAt < 5 * minuteMs) return { elapsedPercent };

  const burnRatePerHour = (current.usedPercent - first.usedPercent) * (60 * minuteMs) / (current.observedAt - first.observedAt);
  if (!Number.isFinite(burnRatePerHour) || burnRatePerHour > 100) return { elapsedPercent };
  if (burnRatePerHour <= 0) return { elapsedPercent, burnRatePerHour, forecast: { kind: 'stable' } };
  const minutes = (100 - current.usedPercent) / burnRatePerHour * 60;
  const forecast = minutes < (current.resetsAt - now) / minuteMs ? { kind: 'runs-out' as const, minutes } : { kind: 'lasts' as const };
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
