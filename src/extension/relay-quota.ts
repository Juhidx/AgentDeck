import { safeAccountLabel } from '../runtime/private-text';
import { quotaPoolName, resetWindow, type QuotaRefreshResult, type QuotaWindow } from '../shared/quotas';
import type { McpAdapterStatus, QuotaAdvisory, RelayProvider } from '../shared/relay';
import type { RelayHealthUpdate } from '../shared/rpc';
import { percentage } from '../shared/validation';

const quotaFreshnessMs = 30 * 60_000;

export function relayHealthUpdate(adapters: readonly McpAdapterStatus[], quotas: QuotaRefreshResult | undefined,
  now: number): RelayHealthUpdate {
  const advisories: QuotaAdvisory[] = [];
  const health = adapters.map(adapter => {
    if (adapter.state === 'unavailable') return adapter;
    const reading = activeReading(adapter.provider, quotas, now);
    if (!reading) return adapter;
    const weekly = reading.windows.filter(window =>
      resetWindow(window.durationMinutes) === 'weekly' && Date.parse(window.resetsAt ?? '') > now);
    const usage = Math.max(...(weekly.length ? weekly : reading.windows).map(window => window.usedPercent));
    for (const window of weekly) {
      if (window.usedPercent < 80) continue;
      advisories.push({
        provider: adapter.provider, accountLabel: reading.accountLabel, usedPercent: window.usedPercent,
        windowLabel: window.pool ? `${quotaPoolName(window.pool)} weekly` : 'Weekly',
        level: window.usedPercent >= 90 ? 'critical' : 'warn',
      });
    }
    return {
      ...adapter,
      remainingPercent: 100 - usage,
      state: weekly.length && usage >= 80 ? 'degraded' as const : adapter.state,
    };
  });
  return { type: 'relay:healthUpdate', adapters: health,
    advisories: advisories.sort((first, second) => second.usedPercent - first.usedPercent) };
}

function activeReading(provider: RelayProvider, quotas: QuotaRefreshResult | undefined, now: number):
  { accountLabel: string; windows: QuotaWindow[] } | undefined {
  if (!quotas || provider === 'kimi') return;
  const active = quotas.accounts.find(card => card.provider === provider && card.isActive);
  const reading = active ?? quotas.profiles[provider];
  if (reading?.status !== 'available' || active?.source === 'cached-inactive') return;
  const observed = Date.parse(reading.observedAt ?? '');
  if (!Number.isFinite(observed) || observed > now || now - observed > quotaFreshnessMs) return;
  const windows = reading.windows.filter(window => percentage(window.usedPercent) &&
    (window.resetsAt === null || Date.parse(window.resetsAt) > now));
  if (!windows.length) return;
  return { accountLabel: active ? safeAccountLabel(active.accountLabel) ?? 'Active account' : 'Local profile', windows };
}
