export interface QuotaWindow {
  kind: 'primary' | 'secondary';
  usedPercent: number;
  durationMinutes: number | null;
  resetsAt: string | null;
}

export type CodexQuotaSnapshot =
  | { provider: 'codex'; status: 'available'; observedAt: string; windows: QuotaWindow[] }
  | { provider: 'codex'; status: 'no-data' | 'unreadable' };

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
