const assert = require('node:assert/strict');
const { mkdir, readFile, readdir, stat, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { AnalyticsStateStore, HookActivityAnalyticsCollector, IncrementalLogAnalyticsCollector,
  StoredHookActivityCollector, UsageAnalyticsCoordinator, UsageAnalyticsRegistry } =
  require('../dist/runtime/analytics');
const { storeEvent } = require('../dist/runtime/event-store');
const { tempDirectory } = require('./helpers/fixture.cjs');

test('analytics handles are stable, separated by purpose, and backed by one private salt', async t => {
  const directory = join(await tempDirectory(t, 'AgentDeck analytics '), 'analytics');
  const first = new AnalyticsStateStore(directory);
  const second = new AnalyticsStateStore(directory);
  const identity = 'fixture/project/session.jsonl';
  const [left, right] = await Promise.all([first.handle('file', identity), second.handle('file', identity)]);
  assert.match(left, /^[a-f0-9]{64}$/);
  assert.equal(left, right);
  assert.notEqual(await first.handle('project', identity), left);
  const saltPath = join(directory, 'salt.key');
  assert.match(await readFile(saltPath, 'utf8'), /^[a-f0-9]{64}$/);
  if (process.platform !== 'win32') assert.equal((await stat(saltPath)).mode & 0o777, 0o600);
});

test('analytics preferences recover from corrupt JSON and serialize concurrent patches', async t => {
  const directory = join(await tempDirectory(t, 'AgentDeck analytics '), 'analytics');
  const first = new AnalyticsStateStore(directory);
  const second = new AnalyticsStateStore(directory);
  assert.equal((await first.preferences()).advice.enabled, false);
  await assert.rejects(stat(directory), { code: 'ENOENT' });
  await mkdir(directory);
  const path = join(directory, 'preferences.json');
  await writeFile(path, JSON.stringify({ schemaVersion: 1, showUsageDiagnostics: true, showCostliestTurns: true, displayCurrency: 'EUR' }));
  const legacy = await first.preferences();
  assert.equal(legacy.displayCurrency, 'EUR');
  assert.equal(legacy.showUsageDiagnostics, false);
  assert.equal(legacy.showCostliestTurns, false);
  await first.updatePreferences({ showUsageDiagnostics: true });
  assert.equal((await second.preferences()).showUsageDiagnostics, true);
  assert.equal((await second.preferences()).showCostliestTurns, false);
  for (const corrupt of ['{broken', '{invalid', '{incomplete', '{truncated']) {
    await writeFile(path, corrupt);
    assert.equal((await first.preferences()).displayCurrency, 'USD');
  }
  assert.equal((await readdir(directory)).filter(name => /^preferences\.json\.corrupt-\d+$/.test(name)).length, 3);

  await Promise.all([
    first.updatePreferences({ displayCurrency: 'EUR', advice: { maxTokens: 512 } }),
    second.updatePreferences({ compactNumbers: false, advice: { enabled: true } }),
  ]);
  const result = await first.preferences();
  assert.equal(result.displayCurrency, 'EUR');
  assert.equal(result.compactNumbers, false);
  assert.equal(result.advice.enabled, true);
  assert.equal(result.advice.maxTokens, 512);

  const saved = await first.updatePreferences({ timeZone: 'Europe/Helsinki',
    advice: { baseUrl: 'https://example.test/compat' } });
  const patched = await first.updatePreferences({ timeZone: 'Invalid/Zone',
    advice: { baseUrl: 'https://user:password@example.test', maxTokens: 0, enabled: false } });
  assert.equal(patched.timeZone, saved.timeZone);
  assert.equal(patched.advice.baseUrl, saved.advice.baseUrl);
  assert.equal(patched.advice.maxTokens, saved.advice.maxTokens);
  assert.equal(patched.advice.enabled, false);
  await assert.rejects(first.updatePreferences({ customModelPricingJson: '{bad', displayCurrency: 'USD' }), /JSON object/);
  assert.deepEqual(await first.preferences(), patched);

  await writeFile(path, '{"schemaVersion":2}');
  await assert.rejects(first.updatePreferences({ displayCurrency: 'USD' }), /newer AgentDeck/);
  assert.equal(await readFile(path, 'utf8'), '{"schemaVersion":2}');
});

test('analytics refresh shares active work and fences late results after cancellation', async () => {
  const passes = [];
  const collector = {
    provider: 'codex',
    refresh(request) {
      return new Promise((resolve, reject) => passes.push({ request, resolve, reject }));
    },
  };
  const registry = new UsageAnalyticsRegistry([collector]);
  assert.throws(() => new UsageAnalyticsRegistry([collector, collector]), /Duplicate analytics collector/);
  const coordinator = new UsageAnalyticsCoordinator(registry);
  const progress = [];
  const first = coordinator.refresh('codex', update => progress.push(update));
  assert.equal(coordinator.refresh('codex'), first);
  await Promise.resolve();
  coordinator.invalidate('codex');
  const second = coordinator.refresh('codex');
  await Promise.resolve();
  const joined = [];
  const listener = update => joined.push(update);
  assert.equal(coordinator.refresh('codex', () => { throw new Error('Offline listener'); }), second);
  assert.equal(coordinator.refresh('codex', listener), second);
  assert.equal(coordinator.refresh('codex', listener), second);
  const update = { state: 'indexing', filesCompleted: 0, filesTotal: 1, bytesRead: 0 };
  passes[1].request.reportProgress(update);
  assert.deepEqual(joined, [update]);
  const newer = { provider: 'codex', updatedAt: '2026-12-09T01:00:00Z' };
  const older = { provider: 'codex', updatedAt: '2026-12-09T00:00:00Z' };
  assert.equal(passes[0].request.signal.aborted, true);
  passes[0].request.reportProgress({ state: 'complete', filesCompleted: 1, filesTotal: 1, bytesRead: 8 });
  passes[1].resolve(newer);
  assert.equal(await second, newer);
  passes[0].resolve(older);
  assert.equal(await first, undefined);
  assert.deepEqual(progress, []);
  assert.equal(coordinator.snapshot('codex'), newer);
  const failed = coordinator.refresh('codex');
  await Promise.resolve();
  passes[2].reject(new Error('Fixture scan failed'));
  await assert.rejects(failed, /Fixture scan failed/);
  assert.equal(coordinator.snapshot('codex'), newer);
  const disposed = coordinator.refresh('codex', listener);
  await Promise.resolve();
  coordinator.dispose();
  assert.equal(passes[3].request.signal.aborted, true);
  passes[3].request.reportProgress(update);
  passes[3].resolve(older);
  assert.equal(await disposed, undefined);
  assert.equal(await coordinator.refresh('codex'), undefined);
  assert.deepEqual(joined, [update]);
  assert.equal(coordinator.snapshot('codex'), undefined);
});

test('analytics collectors pass checkpoints through the store and keep hook activity tokenless', async () => {
  const root = { homeHash: 'a'.repeat(64), directory: 'fixture' };
  const target = { provider: 'codex', homeHash: root.homeHash };
  const checkpoint = { ...target, schemaVersion: 1, files: {} };
  const request = { signal: new AbortController().signal, reportProgress() {} };
  const store = {
    async update(actualTarget, scan, signal) {
      assert.deepEqual(actualTarget, target);
      assert.equal(signal, request.signal);
      return scan(checkpoint);
    },
  };
  class LogCollector extends IncrementalLogAnalyticsCollector {
    async roots() { return [root]; }
    async scanRoot(actualRoot, current, refresh) {
      assert.equal(actualRoot, root);
      assert.equal(refresh, request);
      assert.equal(current, checkpoint);
      return { checkpoint, budgetExhausted: false };
    }
    project(indices) { return { provider: this.provider, indices }; }
  }
  assert.deepEqual(await new LogCollector('codex', store).refresh(request), { provider: 'codex', indices: [checkpoint] });

  const activity = [];
  class HookCollector extends HookActivityAnalyticsCollector {
    async readActivity(signal) {
      assert.equal(signal, request.signal);
      return activity;
    }
  }
  const collector = new HookCollector('cursor');
  const snapshot = await collector.refresh(request);
  assert.equal(snapshot.provider, 'cursor');
  assert.equal(snapshot.activity, activity);
  assert.equal(snapshot.capabilities.sessions, true);
  assert.equal(snapshot.capabilities.tokens, false);
  assert.equal(snapshot.capabilities.costs, false);
  await assert.rejects(collector.refresh({ ...request, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('Cursor and Kimi analytics count only observed sessions and prompt starts from stored hooks', async t => {
  const home = await tempDirectory(t, 'AgentDeck hook analytics ');
  let time = Date.now() - 10_000;
  async function hook(provider, sessionId, sourceEvent, fields = {}) {
    await storeEvent({
      provider, sessionId, sourceEvent, kind: 'agent.active',
      occurredAt: new Date(time += 100).toISOString(), ...fields,
    }, home);
  }

  await hook('cursor', 'shared-fixture-id', 'beforeSubmitPrompt', { turnId: 'generation' });
  await hook('cursor', 'shared-fixture-id', 'beforeSubmitPrompt', { turnId: 'generation' });
  await hook('cursor', 'shared-fixture-id', 'postToolUse', { turnId: 'generation' });
  await hook('cursor', 'cursor-new-session', 'sessionStart', { kind: 'session.started' });
  await hook('kimi', 'shared-fixture-id', 'UserPromptSubmit');
  await hook('kimi', 'shared-fixture-id', 'TurnStarted', { turnId: 'turn-one' });
  await hook('kimi', 'shared-fixture-id', 'TurnStarted', { turnId: 'turn-two' });
  await hook('kimi', 'kimi-legacy-session', 'UserPromptSubmit');
  await hook('codex', 'another-provider', 'UserPromptSubmit');

  const coordinator = new UsageAnalyticsCoordinator(new UsageAnalyticsRegistry([
    new StoredHookActivityCollector('cursor', home), new StoredHookActivityCollector('kimi', home),
  ]));
  t.after(() => coordinator.dispose());
  const [cursor, kimi] = await Promise.all([coordinator.refresh('cursor'), coordinator.refresh('kimi')]);
  assert.deepEqual(cursor.activity, { sessions: 2, turns: 1 });
  assert.deepEqual(kimi.activity, { sessions: 2, turns: 3 });
  for (const snapshot of [cursor, kimi]) {
    assert.equal(snapshot.capabilities.tokens, false);
    assert.equal(snapshot.capabilities.costs, false);
    assert.equal(snapshot.buckets, undefined);
    assert.equal(JSON.stringify(snapshot).includes('shared-fixture-id'), false);
  }
  await assert.rejects(stat(join(home, 'analytics')), { code: 'ENOENT' });
});
