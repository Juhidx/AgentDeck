const assert = require('node:assert/strict');
const { readFile, readdir, truncate, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { readQuotaNexusHistory, UnreadableQuotaNexusSource } = require('../dist/runtime/quota-nexus-state');
const { mergeQuotaNexusHistory } = require('../dist/runtime/quota-nexus-history');
const files = require('../dist/runtime/files');
const { tempDirectory } = require('./helpers/fixture.cjs');

test('legacy history merges timestamps per series and keeps provider identity private', async t => {
  const home = await tempDirectory(t, 'AgentDeck quota archive ');
  const history = join(home, 'quotas', 'history');
  const key = 'ag:fixture@example.test:gemini';
  const now = Date.now();
  await mergeQuotaNexusHistory({ [key]: [[now, 73]], malformed: [[now, 91]] }, 'fixture', home);
  await mergeQuotaNexusHistory({ [key]: [[now + 60_000, 70], [now, 72], ['invalid', 52]],
    'cc:cc-wk': [[now, 40]] }, 'fixture', home);
  const [file] = await readdir(history);
  const bytes = await readFile(join(history, file), 'utf8');
  assert.doesNotMatch(bytes, /fixture@example\.test|reset|account/);
  const { series } = JSON.parse(bytes);
  assert.deepEqual(series.map(({ provider, samples }) => [provider, samples]), [
    ['antigravity', [[now, 27], [now + 60_000, 30]]],
    ['claude', [[now, 60]]],
  ]);
  await mergeQuotaNexusHistory({ [key]: [[now + 60_000, 70], [now, 72]] }, 'fixture', home);
  assert.equal(await readFile(join(history, file), 'utf8'), bytes);

  await mergeQuotaNexusHistory(null, 'fixture', home);
  assert.equal(await readFile(join(history, file), 'utf8'), bytes);
  await writeFile(join(history, file), '{invalid');
  await mergeQuotaNexusHistory({ [key]: [[now, 73]] }, 'fixture', home);
  const quarantine = (await readdir(history)).find(name => name.startsWith(`${file}.corrupt-`));
  assert.ok(quarantine);
  assert.equal(await readFile(join(history, quarantine), 'utf8'), '{invalid');
  assert.deepEqual(JSON.parse(await readFile(join(history, file), 'utf8')).series[0].samples, [[now, 27]]);
});

test('history reader includes committed WAL data without changing VS Code storage', async t => {
  let sqlite;
  try { sqlite = require('node:sqlite'); } catch { t.skip('Node SQLite is unavailable.'); return; }
  const home = await tempDirectory(t, 'AgentDeck legacy DB ');
  const path = join(home, 'state.vscdb');
  const scratch = join(home, 'AgentDeck private');
  const database = new sqlite.DatabaseSync(path);
  try {
    database.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB); PRAGMA journal_mode = WAL;');
    const history = { 'cx:cx-5-hour': [[Date.now(), 83]] };
    database.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('Quota-Nexus.Quota-Nexus',
      JSON.stringify({ 'nexus.history.v1': history }));
    database.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('other-extension', 'unrelated non-JSON state');
    const paths = [path, `${path}-wal`, `${path}-shm`];
    const original = await Promise.all(paths.map(file => readFile(file)));
    assert.deepEqual(await readQuotaNexusHistory(path, home, scratch), history);
    assert.deepEqual(await Promise.all(paths.map(file => readFile(file))), original);
    assert.deepEqual(await readdir(scratch), []);
    assert.equal(await readQuotaNexusHistory(join(home, 'missing.vscdb'), home, scratch), undefined);

    const readBoundedFile = files.readBoundedFile;
    let attempts = 0;
    const holdSnapshot = t.mock.method(files, 'readBoundedFile', async (file, options) => {
      if (file === path && ++attempts === 1) throw Object.assign(new Error('Fixture lock'), { code: 'EBUSY' });
      return readBoundedFile(file, options);
    });
    try {
      assert.deepEqual(await readQuotaNexusHistory(path, home, scratch), history);
      assert.equal(attempts, 2);
    } finally {
      holdSnapshot.mock.restore();
    }
    database.prepare('UPDATE ItemTable SET value = ? WHERE key = ?').run('{invalid', 'Quota-Nexus.Quota-Nexus');
    await assert.rejects(readQuotaNexusHistory(path, home, scratch), UnreadableQuotaNexusSource);
    assert.deepEqual(await readdir(scratch), []);
  } finally {
    database.close();
  }
  await truncate(path, 64 * 1024 * 1024 + 1);
  await assert.rejects(readQuotaNexusHistory(path, home, scratch), UnreadableQuotaNexusSource);
});
