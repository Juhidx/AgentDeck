import { CodexContextSnapshot, CodexQuotaSnapshot, quotaReadErrorCode, QuotaWindow } from '../shared/quotas';
import { readCodexQuotas } from './codex';
import { codexConversationContext } from './sources/codex-source';
import { object } from './files';
import { agentDeckHome, codexHome } from './paths';
import { defaultQuotaAccount, quotaSnapshotPath } from './quota-scope';
import { QuotaCollectionOptions, QuotaObservations } from './quotas/base';
import { SharedQuotaCache } from './quotas/shared-cache';

export async function sharedCodexQuotas(refresh = false, accountId = defaultQuotaAccount,
  { home = agentDeckHome(), profile = codexHome(), clock = Date.now }: QuotaCollectionOptions & { profile?: string } = {},
): Promise<CodexQuotaSnapshot> {
  const observations = new QuotaObservations(home, clock);
  const file = quotaSnapshotPath(home, 'codex', profile, accountId);
  const cache = new SharedQuotaCache(file, parseCodexSnapshot, {
    busySnapshot: { provider: 'codex', status: 'unreadable' }, staleOnTimeout: true, clock,
  });
  const snapshot = await cache.load(refresh ? 500 : 15_000, async () => {
    const collected = await readCodexQuotas(profile);
    await observations.recordObservation(collected, profile, accountId);
    return { snapshot: collected };
  });
  if (snapshot.status === 'available') {
    await observations.scheduleResets(snapshot, profile, accountId);
  } else await observations.wakeWatcher();
  return snapshot;
}

export function parseCodexSnapshot(raw: unknown): CodexQuotaSnapshot | undefined {
  const value = object(raw);
  if (value?.provider !== 'codex') return;
  if (value.status === 'unreadable') {
    const code = quotaReadErrorCode(value.code);
    return { provider: 'codex', status: 'unreadable', ...(code && { code }) };
  }
  if (value.status === 'no-data' || value.status === 'unavailable' || value.status === 'auth-required') {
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
    const reading = row && codexConversationContext(row.sessionId, row.observedAt, row.usedTokens, row.capacityTokens, row);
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
