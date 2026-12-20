const assert = require('node:assert/strict');
const { mkdir, readFile, readdir, stat, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { AnalyticsIndexStore, AnalyticsMaintenance, AnalyticsStateStore } = require('../dist/runtime/analytics');
const { tempDirectory } = require('./helpers/fixture.cjs');

const bucket = {
  turns: 1, sessions: 1, inputTokens: 10, outputTokens: 2, cacheReadTokens: 1,
  pricedTokens: 12, totalTokens: 12, costUsd: 0.0001, byModel: {},
};

function indexFor(target, files = {}) {
  return { schemaVersion: 1, ...target, updatedAt: '2026-12-09T08:00:00.000Z', files };
}

async function fixture(t) {
  const root = await tempDirectory(t, 'AgentDeck index ');
  const directory = join(root, 'analytics');
  const index = new AnalyticsIndexStore(directory);
  const state = new AnalyticsStateStore(directory);
  const maintenance = new AnalyticsMaintenance(directory);
  return { root, directory, index, state, maintenance };
}

test('analytics publishes private, per-root checkpoints and serializes concurrent updates', async t => {
  const { directory, index, state } = await fixture(t);
  const rootA = { provider: 'claude', homeHash: await state.handle('home', 'profile A') };
  const rootB = { provider: 'claude', homeHash: await state.handle('home', 'profile B') };
  const checkpoint = {
    dev: 1, ino: Number.MAX_SAFE_INTEGER + 2, size: 128, mtimeMs: 42, byteOffset: 96,
    bucketGranularity: 'utc-hour', buckets: { '2026-12-09T08': bucket },
  };

  const rawName = 'fixtures/sample-session.jsonl';
  const fileA = await state.handle('file', rawName);
  const fileB = await state.handle('file', 'fixtures/another-session.jsonl');
  await Promise.all([fileA, fileB].map(file => index.update(rootA, async current =>
    indexFor(rootA, { ...current?.files, [file]: checkpoint }))));
  await index.update(rootB, async () => indexFor(rootB));

  assert.deepEqual(Object.keys((await index.read(rootA)).files).sort(), [fileA, fileB].sort());
  assert.deepEqual(await index.read(rootB), indexFor(rootB));
  const path = join(directory, `claude-${rootA.homeHash}.index.json`);
  assert.equal((await readFile(path, 'utf8')).includes(rawName), false);
  await assert.rejects(index.update(rootA, async () => indexFor(rootA, { [rawName]: checkpoint })), /Invalid analytics checkpoint/);
  await assert.rejects(index.update(rootA, async () => indexFor(rootA, {
    [fileA]: { ...checkpoint, buckets: { '2026-02-31T08': bucket } },
  })), /Invalid analytics checkpoint/);
  assert.equal(Object.keys((await index.read(rootA)).files).length, 2);
});

test('analytics quarantines corrupt checkpoints and preserves future versions on read or rebuild', async t => {
  const { directory, index, state } = await fixture(t);
  const target = { provider: 'codex', homeHash: await state.handle('home', 'profile') };
  const filename = `codex-${target.homeHash}.index.json`;
  const path = join(directory, filename);
  for (const corrupt of ['{broken', '{invalid', '{incomplete', '{truncated']) {
    await writeFile(path, corrupt);
    assert.equal(await index.read(target), undefined);
  }
  assert.equal((await readdir(directory)).filter(name => name.startsWith(`${filename}.corrupt-`)).length, 3);

  await index.rebuild(target, async () => indexFor(target));
  assert.deepEqual(await index.read(target), indexFor(target));
  if (process.platform === 'win32') {
    const files = require('../dist/runtime/files');
    const readBoundedFile = files.readBoundedFile;
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      let attempts = 0;
      const read = t.mock.method(files, 'readBoundedFile', async (...args) => {
        if (args[0] === path && ++attempts === 1) throw Object.assign(new Error('Fixture sharing error'), { code });
        return readBoundedFile(...args);
      });
      try {
        assert.deepEqual(await new AnalyticsIndexStore(directory).read(target), indexFor(target));
        assert.equal(attempts, 2);
      } finally {
        read.mock.restore();
      }
    }
  }
  await writeFile(path, '{"schemaVersion":2}');
  await assert.rejects(index.read(target), /newer AgentDeck/);
  await assert.rejects(index.rebuild(target, async () => indexFor(target)), /newer AgentDeck/);
  assert.equal(await readFile(path, 'utf8'), '{"schemaVersion":2}');
  await assert.rejects(index.read({ provider: 'codex', homeHash: '../outside' }), /Invalid analytics index target/);
});

test('cancelled rebuilds preserve the last checkpoint and maintenance only clears selected derived files', async t => {
  const { root, directory, index, state, maintenance } = await fixture(t);
  assert.deepEqual(await maintenance.inventory(), []);
  assert.equal(await maintenance.clear({ category: 'index' }), 0);
  await assert.rejects(stat(directory), { code: 'ENOENT' });

  const codex = { provider: 'codex', homeHash: await state.handle('home', 'codex root') };
  const claude = { provider: 'claude', homeHash: await state.handle('home', 'claude root') };
  await index.update(codex, async () => indexFor(codex));
  await index.update(claude, async () => indexFor(claude));
  await state.updatePreferences({ displayCurrency: 'EUR' });
  const unrelated = join(directory, 'notes.json');
  const source = join(root, 'transcript.jsonl');
  await mkdir(join(directory, 'unrelated'));
  await writeFile(unrelated, 'user-owned file');
  await writeFile(source, 'provider source');

  const controller = new AbortController();
  await assert.rejects(index.rebuild(codex, async () => {
    assert.deepEqual(await index.read(codex), indexFor(codex));
    controller.abort();
    return { ...indexFor(codex), updatedAt: '2026-12-09T09:00:00.000Z' };
  }, controller.signal), { name: 'AbortError' });
  assert.deepEqual(await index.read(codex), indexFor(codex));

  const inventory = await maintenance.inventory();
  assert.equal(inventory.length, 4);
  const codexInventory = inventory.find(entry => entry.provider === 'codex');
  assert.equal(codexInventory.count, 1);
  assert.equal(codexInventory.schemaVersion, 1);
  assert.equal(JSON.stringify(inventory).includes(codex.homeHash), false);
  assert.equal(JSON.stringify(inventory).includes(root), false);
  assert.equal(await maintenance.clear({ category: 'index', provider: 'codex' }), 1);
  assert.equal(await index.read(codex), undefined);
  assert.deepEqual(await index.read(claude), indexFor(claude));
  assert.equal(await maintenance.clear({ category: 'preferences' }), 1);
  assert.equal((await state.preferences()).displayCurrency, 'USD');
  assert.equal(await readFile(unrelated, 'utf8'), 'user-owned file');
  assert.equal(await readFile(source, 'utf8'), 'provider source');
  assert.equal(await state.handle('home', 'codex root'), codex.homeHash);
});
