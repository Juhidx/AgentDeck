'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { tempDirectory } = require('./helpers/fixture.cjs');

const { readCodexQuotas } = require('../dist/runtime/codex');
const { clearCodexRolloutCaches } = require('../dist/runtime/sources/codex-source');
const { checkLowQuota, checkLowQuotaReadings } = require('../dist/runtime/quota-low');
const { readAlerts } = require('../dist/runtime/alerts/store');
const { invalidateGhTokenCache, readGhToken } = require('../dist/runtime/quotas/copilot-auth');
const { QuotaHistory } = require('../dist/runtime/quota-history');
const { AccountIndexStore } = require('../dist/runtime/accounts/index-store');
const { AutoSwitchService } = require('../dist/runtime/accounts/auto-switch-service');
const { hash } = require('../dist/runtime/files');
const locks = require('../dist/runtime/locks');

test('Wave 11 P1-1: readCodexQuotas caches unchanged rollouts and re-applies config.toml immediately', async t => {
  clearCodexRolloutCaches();
  const home = await tempDirectory(t, 'AgentDeck Wave11 codex ');
  const dayDir = join(home, 'sessions', '2026', '12', '20');
  await fs.mkdir(dayDir, { recursive: true });
  const rollout = join(dayDir, 'rollout-2026-12-20T10-00-00-cached-session.jsonl');
  await fs.writeFile(rollout, [
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-20T10:00:00Z', payload: { turn_id: 't1', model: 'gpt-6.3-astra' } }),
    JSON.stringify({
      type: 'event_msg', timestamp: '2026-12-20T10:01:00Z',
      payload: {
        type: 'token_count', turn_id: 't1',
        info: { last_token_usage: { total_tokens: 70_000 }, model_context_window: 258_400 },
        rate_limits: { primary: { used_percent: 12, window_minutes: 300, resets_in_seconds: 3600 } },
      },
    }),
  ].join('\n') + '\n');

  const realOpen = fs.open;
  let rolloutOpens = 0;
  t.mock.method(fs, 'open', (filePath, ...args) => {
    if (String(filePath) === rollout) rolloutOpens++;
    return realOpen(filePath, ...args);
  });

  const first = await readCodexQuotas(home);
  assert.equal(first.status, 'available');
  assert.equal(first.context.active.capacityTokens, 258_400);
  assert.equal(rolloutOpens, 1);

  const second = await readCodexQuotas(home);
  assert.equal(second.context.active.capacityTokens, 258_400);
  assert.equal(rolloutOpens, 1, 'unchanged rollout must be served from FileReadCache');

  await fs.writeFile(join(home, 'config.toml'), 'model_auto_compact_token_limit = 700000\n');
  const third = await readCodexQuotas(home);
  assert.equal(third.context.active.capacityTokens, 700_000);
  assert.equal(rolloutOpens, 1, 'config.toml update must apply without re-reading unchanged rollout');

  // Regression: rollout omitting info.model_context_window must still pick up config.toml fallback from cache.
  const noCapHome = await tempDirectory(t, 'AgentDeck Wave11 codex-nocap ');
  const noCapDir = join(noCapHome, 'sessions', '2026', '12', '20');
  await fs.mkdir(noCapDir, { recursive: true });
  const noCapRollout = join(noCapDir, 'rollout-2026-12-20T11-00-00-nocap-session.jsonl');
  await fs.writeFile(noCapRollout, [
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-20T11:00:00Z', payload: { turn_id: 't1', model: 'gpt-6.3-astra' } }),
    JSON.stringify({
      type: 'event_msg', timestamp: '2026-12-20T11:01:00Z',
      payload: {
        type: 'token_count', turn_id: 't1',
        info: { last_token_usage: { total_tokens: 70_000 } },
        rate_limits: { primary: { used_percent: 12, window_minutes: 300, resets_in_seconds: 3600 } },
      },
    }),
  ].join('\n') + '\n');

  const withoutConfig = await readCodexQuotas(noCapHome);
  assert.equal(withoutConfig.context, undefined);

  await fs.writeFile(join(noCapHome, 'config.toml'), 'model_context_window = 500000\n');
  const withWindow = await readCodexQuotas(noCapHome);
  assert.equal(withWindow.context.active.capacityTokens, 500_000);
  assert.equal(withWindow.context.active.usedTokens, 70_000);

  await fs.writeFile(join(noCapHome, 'config.toml'), 'model_context_window = 500000\nmodel_auto_compact_token_limit = 350000\n');
  const withAutoCompact = await readCodexQuotas(noCapHome);
  assert.equal(withAutoCompact.context.active.capacityTokens, 350_000);
});

test('Wave 11 P1-2: checkLowQuotaReadings skips alerts.json.lock on healthy readings when no cycle exists', async t => {
  const home = await tempDirectory(t, 'AgentDeck Wave11 low-quota ');
  const now = Date.parse('2026-12-20T12:00:00Z');
  const resetsAt = new Date(now + 3600_000).toISOString();
  const providerHome = join(home, 'codex');

  const realWithLock = locks.withFileLock;
  let lockOpens = 0;
  t.mock.method(locks, 'withFileLock', (lockPath, ...args) => {
    if (String(lockPath).endsWith('alerts.json.lock')) lockOpens++;
    return realWithLock(lockPath, ...args);
  });

  await checkLowQuotaReadings([{
    provider: 'codex', observedAt: new Date(now).toISOString(), accountId: 'acct_healthy',
    accountLabel: 'Healthy', mirrorsProfile: true,
    windows: [{ kind: 'primary', usedPercent: 10, durationMinutes: 300, resetsAt }],
  }], providerHome, home, now);
  assert.equal(lockOpens, 0, 'healthy mirrorsProfile reading with no active cycle must not acquire alerts.json.lock');

  // Trigger a profile-level low quota alert, then verify a healthy mirrorsProfile reading adopts it.
  await checkLowQuota({
    provider: 'codex', status: 'available', observedAt: new Date(now).toISOString(),
    windows: [{ kind: 'primary', usedPercent: 90, durationMinutes: 300, resetsAt }],
  }, providerHome, home, undefined, now);
  assert.equal(lockOpens, 1);

  await checkLowQuotaReadings([{
    provider: 'codex', observedAt: new Date(now + 1000).toISOString(), accountId: 'acct_healthy',
    accountLabel: 'Healthy', mirrorsProfile: true,
    windows: [{ kind: 'primary', usedPercent: 10, durationMinutes: 300, resetsAt }],
  }], providerHome, home, now + 1000);
  assert.equal(lockOpens, 2, 'healthy mirrorsProfile reading must still adopt an existing profile cycle');
  const alerts = await readAlerts(home);
  assert.equal(alerts.history[0].event.accountId, 'acct_healthy');
});

test('Wave 11 P1-3: readGhToken caches tokens, backs off failures, and resets on invalidation', async t => {
  invalidateGhTokenCache();
  t.after(() => invalidateGhTokenCache());
  let now = 1_000_000;
  let calls = 0;
  let mode = 'fail';
  t.mock.method(childProcess, 'execFile', (_file, _args, _opts, cb) => {
    calls++;
    if (mode === 'fail') cb(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), '');
    else cb(null, 'gho_valid_token_123\n');
    return {};
  });

  assert.equal(await readGhToken(() => now), undefined);
  assert.equal(calls, 1);
  // Within 60s initial backoff -> no second spawn.
  now += 30_000;
  assert.equal(await readGhToken(() => now), undefined);
  assert.equal(calls, 1);
  // Past 60s backoff -> spawns again, now succeeds and caches for 5 minutes.
  now += 31_000;
  mode = 'ok';
  assert.equal(await readGhToken(() => now), 'gho_valid_token_123');
  assert.equal(calls, 2);
  now += 240_000;
  assert.equal(await readGhToken(() => now), 'gho_valid_token_123');
  assert.equal(calls, 2);
  // Invalidation forces fresh lookup immediately.
  invalidateGhTokenCache();
  assert.equal(await readGhToken(() => now), 'gho_valid_token_123');
  assert.equal(calls, 3);
});

test('Wave 11 P1-4: QuotaHistory, AccountIndexStore, and AutoSwitchService skip redundant locks and parses', async t => {
  const home = await tempDirectory(t, 'AgentDeck Wave11 caches ');
  const now = Date.parse('2026-12-20T12:00:00Z');
  const resetsAt = new Date(now + 3600_000).toISOString();
  const providerHome = join(home, 'codex');

  const realOpen = fs.open;
  const realWithLock = locks.withFileLock;
  let historyLockOpens = 0;
  let indexOpens = 0;
  let writeLockOpens = 0;
  t.mock.method(fs, 'open', (filePath, ...args) => {
    if (String(filePath).endsWith('index.json')) indexOpens++;
    return realOpen(filePath, ...args);
  });
  t.mock.method(locks, 'withFileLock', (lockPath, ...args) => {
    const p = String(lockPath);
    if (p.endsWith('.jsonl.lock')) historyLockOpens++;
    if (p.endsWith('write.lock')) writeLockOpens++;
    return realWithLock(lockPath, ...args);
  });

  // 1. QuotaHistory skips lock on repeated identical snapshot.
  const history = new QuotaHistory(home, () => now);
  const snapshot = {
    provider: 'codex', status: 'available', observedAt: new Date(now).toISOString(),
    windows: [{ kind: 'primary', usedPercent: 25, durationMinutes: 300, resetsAt }],
  };
  await history.record(snapshot, providerHome, 'acct_1');
  assert.equal(historyLockOpens, 1);
  await history.record(snapshot, providerHome, 'acct_1');
  assert.equal(historyLockOpens, 1, 'duplicate cached observation must skip history lock');

  // 2. AccountIndexStore caches unchanged index.json reads.
  const acct1 = 'acct_11111111111111111111111111111111';
  const acct2 = 'acct_22222222222222222222222222222222';
  const store = new AccountIndexStore(home, 'codex', () => undefined, () => now);
  await store.withWriteLock(async () => {
    await store.save({
      schemaVersion: 1, provider: 'codex', activeAccountId: acct1,
      policy: { enabled: true, weeklyRemainingThreshold: 5, lockDurationMinutes: 30 },
      accounts: [
        { accountId: acct1, provider: 'codex', label: 'A', isActive: true, authState: 'ok', storageMode: 'vault-file', resetGrantCount: 0 },
        { accountId: acct2, provider: 'codex', label: 'B', isActive: false, authState: 'ok', storageMode: 'vault-file', resetGrantCount: 0 },
      ],
    });
  });
  indexOpens = 0;
  writeLockOpens = 0;
  assert.equal((await store.list()).accounts.length, 2);
  await store.list();
  await store.list();
  assert.equal(indexOpens, 1, 'unchanged index.json must be served from FileReadCache');

  // 3. AutoSwitchService skips write.lock when no switch is needed.
  const switchTarget = join(providerHome, 'auth.json');
  const profileHash = hash(providerHome);
  const service = new AutoSwitchService(store, {}, async () => switchTarget, {}, () => now);
  const healthyCards = [
    {
      provider: 'codex', accountId: acct1, accountLabel: 'A', profileHash, isActive: true,
      source: 'codex-rollout', status: 'available', observedAt: new Date(now).toISOString(),
      windows: [{ kind: 'secondary', usedPercent: 20, durationMinutes: 10_080, resetsAt }],
    },
    {
      provider: 'codex', accountId: acct2, accountLabel: 'B', profileHash, isActive: false,
      source: 'codex-rollout', status: 'available', observedAt: new Date(now).toISOString(),
      windows: [{ kind: 'secondary', usedPercent: 10, durationMinutes: 10_080, resetsAt }],
    },
  ];
  assert.equal(await service.switchForQuota(healthyCards, () => true), undefined);
  assert.equal(writeLockOpens, 0, 'healthy cards must skip write.lock in switchForQuota');
});
