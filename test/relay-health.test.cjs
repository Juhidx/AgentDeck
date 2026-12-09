const assert = require('node:assert/strict');
const { test } = require('node:test');
const { relayHealthUpdate } = require('../dist/extension/relay-quota');
const { RelayHealthCache } = require('../dist/runtime/relay/health');

test('Relay health shares a probe across callers and refreshes the cache after expiry', async () => {
  let now = 0;
  let codexProbes = 0;
  let claudeProbes = 0;
  const adapters = new Map([
    ['codex', { readyForRead: async () => { codexProbes++; return true; }, prepareWrite() {} }],
    ['claude', { readyForRead: async () => { claudeProbes++; return true; }, prepareWrite() {}, supportsWrite: async () => false }],
    ['antigravity', { readyForRead: async () => true, prepareWrite() {}, async supportsWrite() { throw new Error('Unavailable'); } }],
    ['copilot', { readyForRead: async () => true }],
    ['kimi', { readyForRead: async () => false }],
  ]);
  const cache = new RelayHealthCache(adapters, async () => ({ state: 'installed' }), () => now, true);
  const first = cache.read();
  assert.equal(cache.read(), first);
  const status = await first;
  assert.deepEqual(status.map(({ route, state, supportsWrite }) => [route, state, supportsWrite]), [
    ['codex', 'ready', true], ['claude', 'degraded', false], ['agy', 'degraded', false],
    ['copilot', 'ready', false], ['kimi', 'unavailable', false],
  ]);
  now += 59_999;
  assert.equal(await cache.read(), status);
  assert.equal(codexProbes, 1);
  assert.equal(claudeProbes, 1);
  now++;
  await Promise.all([cache.read(), cache.read()]);
  assert.equal(codexProbes, 2);
  assert.equal(claudeProbes, 2);
});

test('Relay advisories use active, fresh weekly windows and expire without a quota refresh', () => {
  const now = Date.parse('2026-12-01T10:00:00Z');
  const iso = millis => new Date(millis).toISOString();
  const weekly = { kind: 'secondary', durationMinutes: 10_080, resetsAt: iso(now + 60_000), usedPercent: 90 };
  const observation = { status: 'available', observedAt: iso(now), windows: [weekly] };
  const adapters = [
    { route: 'codex', provider: 'codex', state: 'ready', supportsWrite: true },
    { route: 'claude', provider: 'claude', state: 'ready', supportsWrite: true },
    { route: 'agy', provider: 'antigravity', state: 'unavailable', supportsWrite: false },
  ];
  const quotas = {
    profiles: { claude: { ...observation, windows: [{ ...weekly, usedPercent: 80 }] }, antigravity: observation },
    accounts: [
      { ...observation, provider: 'codex', isActive: true, source: 'oauth-api', accountLabel: 'Work owner@example.test' },
      { ...observation, provider: 'codex', isActive: false, windows: [{ ...weekly, usedPercent: 100 }] },
    ],
  };
  const result = relayHealthUpdate(adapters, quotas, now);
  assert.deepEqual(result.adapters.map(({ state, remainingPercent }) => [state, remainingPercent]), [
    ['degraded', 10], ['degraded', 20], ['unavailable', undefined],
  ]);
  assert.deepEqual(result.advisories.map(({ accountLabel, level, usedPercent }) => [accountLabel, level, usedPercent]), [
    ['Work [email]', 'critical', 90], ['Local profile', 'warn', 80],
  ]);
  assert.deepEqual(relayHealthUpdate(adapters, quotas, now + 60_000).advisories, []);
  quotas.accounts[0].observedAt = iso(now - 31 * 60_000);
  assert.deepEqual(relayHealthUpdate(adapters, quotas, now).advisories.map(({ provider }) => provider), ['claude']);

  quotas.profiles.codex = observation;
  quotas.accounts[0].status = 'unavailable';
  quotas.accounts.push({ ...observation, provider: 'claude', isActive: true, source: 'cached-inactive',
    windows: [{ ...weekly, usedPercent: 99 }] });
  const fallback = relayHealthUpdate(adapters, quotas, now);
  assert.deepEqual(fallback.adapters.map(({ remainingPercent }) => remainingPercent), [10, 20, undefined]);
  assert.deepEqual(fallback.advisories.map(({ provider, accountLabel, usedPercent }) => [provider, accountLabel, usedPercent]), [
    ['codex', 'Local profile', 90], ['claude', 'Local profile', 80],
  ]);
});
