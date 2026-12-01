import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { CodexContextSnapshot, CodexQuotaSnapshot, QuotaWindow } from '../shared/quotas';
import { readCodexQuotas } from './codex';
import { codexConversationContext } from './sources/codex-source';
import { json, object, writeAtomically } from './files';
import { withFileLock } from './locks';
import { agentDeckHome, codexHome } from './paths';
import { QuotaHistory } from './quota-history';
import { checkLowQuota } from './quota-low';
import { startQuotaResetWatcher } from './quota-reset-watcher';
import { rememberQuotaResets } from './quota-resets';
import { defaultQuotaAccount, quotaSnapshotPath } from './quota-scope';

export async function sharedCodexQuotas(refresh = false, accountId = defaultQuotaAccount): Promise<CodexQuotaSnapshot> {
  const provider = codexHome();
  const home = agentDeckHome();
  const file = quotaSnapshotPath(home, 'codex', provider, accountId);
  const snapshot = await loadCodexQuotas(provider, file, refresh, async collected => {
    await new QuotaHistory(home).record(collected, provider, accountId).catch(() => undefined);
    await checkLowQuota(collected, provider, home, accountId).catch(() => undefined);
  });
  if (snapshot.status === 'available') {
    await rememberQuotaResets(snapshot, provider, home, Date.now(), accountId).catch(() => undefined);
  }
  await startQuotaResetWatcher(home).catch(() => undefined);
  return snapshot;
}

async function loadCodexQuotas(provider: string, file: string, refresh: boolean,
  record: (snapshot: CodexQuotaSnapshot) => Promise<void>): Promise<CodexQuotaSnapshot> {
  const freshAfter = Date.now() - (refresh ? 500 : 15_000);
  const cached = await readCache(file, freshAfter);
  if (cached) return cached;

  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    return await withFileLock(`${file}.lock`, async () => {
      const latest = await readCache(file, freshAfter);
      if (latest) return latest;
      const snapshot = await readCodexQuotas(provider);
      await record(snapshot);
      await writeAtomically(file, json({ checkedAt: Date.now(), snapshot })).catch(() => undefined);
      return snapshot;
    });
  } catch {
    // Another window may be collecting. Prefer its result, then read directly if the cache is unavailable.
    for (let attempt = 0; attempt < 5; attempt++) {
      await setTimeout(40);
      const latest = await readCache(file, freshAfter);
      if (latest) return latest;
    }
    return readCodexQuotas(provider);
  }
}

async function readCache(path: string, freshAfter: number): Promise<CodexQuotaSnapshot | undefined> {
  try {
    const envelope = object(JSON.parse(await readFile(path, 'utf8')));
    const now = Date.now();
    if (typeof envelope?.checkedAt !== 'number' || envelope.checkedAt < freshAfter || envelope.checkedAt > now) return;
    const value = object(envelope.snapshot);
    if (value?.provider !== 'codex') return;
    if (value.status === 'no-data' || value.status === 'unreadable') return { provider: 'codex', status: value.status };
    if (value.status !== 'available' || typeof value.observedAt !== 'string' || !Array.isArray(value.windows)) return;
    const windows = value.windows.map(parseWindow);
    const context = parseContext(value.context);
    if ((!windows.length && !context) || !windows.every(window => window !== undefined)) return;
    return { provider: 'codex', status: 'available', observedAt: value.observedAt, windows, ...(context && { context }) };
  } catch {
    return undefined;
  }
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
