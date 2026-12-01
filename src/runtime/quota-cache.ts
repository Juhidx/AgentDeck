import { CodexContextSnapshot, CodexQuotaSnapshot, QuotaWindow } from '../shared/quotas';
import { readCodexQuotas } from './codex';
import { codexConversationContext } from './sources/codex-source';
import { object } from './files';
import { agentDeckHome, codexHome } from './paths';
import { QuotaHistory } from './quota-history';
import { checkLowQuota } from './quota-low';
import { startQuotaResetWatcher } from './quota-reset-watcher';
import { rememberQuotaResets } from './quota-resets';
import { defaultQuotaAccount, quotaSnapshotPath } from './quota-scope';
import { SharedQuotaCache } from './quotas/shared-cache';

export async function sharedCodexQuotas(refresh = false, accountId = defaultQuotaAccount): Promise<CodexQuotaSnapshot> {
  const provider = codexHome();
  const home = agentDeckHome();
  const file = quotaSnapshotPath(home, 'codex', provider, accountId);
  const cache = new SharedQuotaCache(file, parseCodexSnapshot, {
    busySnapshot: { provider: 'codex', status: 'unreadable' }, staleOnTimeout: true,
  });
  const snapshot = await cache.load(refresh ? 500 : 15_000, async () => {
    const collected = await readCodexQuotas(provider);
    await new QuotaHistory(home).record(collected, provider, accountId).catch(() => undefined);
    await checkLowQuota(collected, provider, home, accountId).catch(() => undefined);
    return { snapshot: collected };
  });
  if (snapshot.status === 'available') {
    await rememberQuotaResets(snapshot, provider, home, Date.now(), accountId).catch(() => undefined);
  }
  await startQuotaResetWatcher(home).catch(() => undefined);
  return snapshot;
}

export function parseCodexSnapshot(raw: unknown): CodexQuotaSnapshot | undefined {
  const value = object(raw);
  if (value?.provider !== 'codex') return;
  if (value.status === 'no-data' || value.status === 'unreadable' || value.status === 'unavailable' || value.status === 'auth-required') {
    return { provider: 'codex', status: value.status };
  }
  if (value.status !== 'available' || typeof value.observedAt !== 'string' || !Array.isArray(value.windows)) return;
  const windows = value.windows.map(parseWindow);
  const context = parseContext(value.context);
  if ((!windows.length && !context) || !windows.every(window => window !== undefined)) return;
  return { provider: 'codex', status: 'available', observedAt: value.observedAt, windows, ...(context && { context }) };
}

function parseContext(raw: unknown): CodexContextSnapshot | undefined {
  const value = object(raw);
  if (!Array.isArray(value?.conversations)) return;
  const conversations = value.conversations.slice(0, 10).flatMap(entry => {
    const row = object(entry);
    const reading = row && codexConversationContext(row.sessionId, row.observedAt, row.usedTokens, row.capacityTokens);
    return reading ? [reading] : [];
  });
  const active = conversations[0];
  if (active) return { active, conversations };
}

function parseWindow(raw: unknown): QuotaWindow | undefined {
  const window = object(raw);
  if (window?.kind !== 'primary' && window?.kind !== 'secondary') return;
  const { kind, usedPercent, durationMinutes, resetsAt } = window;
  if (typeof usedPercent !== 'number' || usedPercent < 0 || usedPercent > 100) return;
  if (durationMinutes !== null && (typeof durationMinutes !== 'number' || durationMinutes <= 0)) return;
  if (resetsAt !== null && typeof resetsAt !== 'string') return;
  return { kind, usedPercent, durationMinutes, resetsAt };
}
