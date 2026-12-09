const assert = require('node:assert/strict');
const { mkdir, readFile, readdir, stat, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { AnalyticsStateStore, UsageAnalyticsCoordinator, UsageAnalyticsRegistry } =
  require('../dist/runtime/analytics');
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

  await writeFile(path, '{"schemaVersion":2}');
  await assert.rejects(first.updatePreferences({ displayCurrency: 'USD' }), /newer AgentDeck/);
  assert.equal(await readFile(path, 'utf8'), '{"schemaVersion":2}');
});

test('analytics refresh shares active work and fences late results after cancellation', async () => {
  const passes = [];
  const collector = {
    provider: 'codex',
    refresh(request) {
      return new Promise(resolve => passes.push({ request, resolve }));
    },
  };
  const registry = new UsageAnalyticsRegistry([collector]);
  const coordinator = new UsageAnalyticsCoordinator(registry);
  const progress = [];
  const first = coordinator.refresh('codex', update => progress.push(update));
  assert.equal(coordinator.refresh('codex'), first);
  await Promise.resolve();
  coordinator.invalidate('codex');
  const second = coordinator.refresh('codex');
  await Promise.resolve();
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
  coordinator.dispose();
  assert.equal(coordinator.snapshot('codex'), undefined);
});
