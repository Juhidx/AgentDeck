const assert = require('node:assert/strict');
const files = require('node:fs/promises');
const { chmod, link, lstat, mkdir, readFile, realpath, rename, rmdir, unlink, writeFile } = files;
const { basename, dirname, join } = require('node:path');
const { test } = require('node:test');
const { applyStageTransaction, recoverStageTransaction } = require('../dist/runtime/relay/stage-transaction');
const { StagedRelayWorkspaces } = require('../dist/runtime/relay/staged-workspaces');
const { createTempHomes } = require('./helpers/fixture.cjs');

test('stage inspection and apply reject hard links and ignore stray claim files', async t => {
  const { root: fixtureRoot } = await createTempHomes(t, 'AgentDeck stage links ');
  const root = await realpath(fixtureRoot);
  const original = join(root, 'target.txt');
  const other = join(root, 'outside-scope.txt');
  await writeFile(original, 'original');
  await writeFile(other, 'outside scope');
  const stages = new StagedRelayWorkspaces();
  const stage = await stages.prepare(root, ['target.txt']);
  const directory = dirname(stage.workspace);
  const { files: baseline } = JSON.parse(await readFile(join(directory, 'stage.json'), 'utf8'));
  await writeFile(join(dirname(directory), '0123456789abcdef'), 'stray file');
  await stages.prepare(root, ['other-target.txt']);
  await assert.rejects(stages.prepare(root, ['target.txt']), /overlaps active Relay stage/);

  const stagedFile = join(stage.workspace, 'target.txt');
  await unlink(stagedFile);
  await link(other, stagedFile);
  assert.equal((await stages.inspect(root, stage.stage_id)).status, 'scope_rejected');
  await assert.rejects(applyStageTransaction(root, directory, stage.workspace, baseline, []), /unshared Relay staged file/);
  assert.equal(await readFile(original, 'utf8'), 'original');
  assert.equal(await readFile(other, 'utf8'), 'outside scope');
});

test('stage publication rejects surviving temporary hard links and releases failed claims', async t => {
  const { root: fixtureRoot } = await createTempHomes(t, 'AgentDeck stage temporary links ');
  const root = await realpath(fixtureRoot);
  const existing = 'a-existing.txt';
  const created = 'z-created.txt';
  const original = join(root, existing);
  const newFile = join(root, created);
  await writeFile(original, 'original');
  const stages = new StagedRelayWorkspaces();
  let blockedTarget = existing;
  let blockedTemporary;
  let remainingLocks = Infinity;
  let attempts = 0;
  t.mock.method(files, 'link', async (source, target) => {
    await link(source, target);
    if (basename(target) === blockedTarget) blockedTemporary = source;
  });
  t.mock.method(files, 'unlink', async path => {
    if (path === blockedTemporary) {
      attempts++;
      if (remainingLocks-- > 0) throw Object.assign(new Error('Fixture busy publication link'), { code: 'EBUSY' });
    }
    return unlink(path);
  });

  await assert.rejects(stages.prepare(root, [existing]), /Could not prepare an unshared Relay staged file/);
  assert.ok(attempts > 0);
  assert.equal(await readFile(original, 'utf8'), 'original');
  // Windows retries a temporarily locked publication link before admitting the stage.
  remainingLocks = process.platform === 'win32' ? 1 : 0;
  attempts = 0;
  const { workspace } = await stages.prepare(root, [existing, created]);
  assert.equal(attempts, process.platform === 'win32' ? 2 : 1);
  assert.equal((await lstat(join(workspace, existing))).nlink, 1);

  await writeFile(join(workspace, existing), 'edited');
  await writeFile(join(workspace, created), 'new');
  const directory = dirname(workspace);
  const { files: baseline } = JSON.parse(await readFile(join(directory, 'stage.json'), 'utf8'));
  const apply = () => applyStageTransaction(root, directory, workspace, baseline, []);
  blockedTarget = created;
  remainingLocks = Infinity;
  assert.deepEqual(await apply(), { status: 'rolled_back', reason: 'apply_failed' });
  assert.equal(await readFile(original, 'utf8'), 'original');
  await assert.rejects(lstat(newFile), { code: 'ENOENT' });
  if (process.platform === 'win32') {
    remainingLocks = 1;
    attempts = 0;
  } else {
    remainingLocks = 0;
  }
  assert.deepEqual(await apply(), { status: 'applied', changed: 2 });
  assert.equal(await readFile(original, 'utf8'), 'edited');
  assert.equal(await readFile(newFile, 'utf8'), 'new');
  assert.equal((await lstat(newFile)).nlink, 1);
});

test('stage apply restores earlier replacements after failure and protects interrupted recovery from drift', async t => {
  const { root: fixtureRoot } = await createTempHomes(t, 'AgentDeck apply transaction ');
  const root = await realpath(fixtureRoot);
  const first = join(root, 'first.txt');
  const second = join(root, 'second.txt');
  await writeFile(first, 'first original');
  await writeFile(second, 'second original');
  const stages = new StagedRelayWorkspaces();
  const stage = await stages.prepare(root, ['first.txt', 'second.txt']);
  const directory = dirname(stage.workspace);
  const { files: baseline } = JSON.parse(await readFile(join(directory, 'stage.json'), 'utf8'));
  await writeFile(join(stage.workspace, 'first.txt'), 'first staged');
  await writeFile(join(stage.workspace, 'second.txt'), 'second staged');
  const apply = () => applyStageTransaction(root, directory, stage.workspace, baseline, []);
  const recover = () => recoverStageTransaction(root, directory, baseline);
  const mockedFailure = () => Object.assign(new Error('Fixture replace failure'), { code: 'EIO' });
  let faultSecond = true;
  let faultRestore = false;
  let failed = false;
  const mock = t.mock.method(files, 'rename', async (source, target) => {
    if (faultSecond && target === second) {
      failed = true;
      throw mockedFailure();
    }
    if (faultRestore && failed && target === first) throw mockedFailure();
    return rename(source, target);
  });
  try {
    assert.deepEqual(await apply(), { status: 'rolled_back', reason: 'apply_failed', code: 'EIO' });
    assert.equal(await readFile(first, 'utf8'), 'first original');
    assert.equal(await readFile(second, 'utf8'), 'second original');

    failed = false;
    faultRestore = true;
    assert.deepEqual(await apply(), { status: 'interrupted', reason: 'recovery_failed', code: 'EIO' });
    assert.equal(await readFile(first, 'utf8'), 'first staged');
    assert.deepEqual(await apply(), { status: 'blocked', reason: 'recovery_required' });
    assert.match((await stages.abandon(root, stage.stage_id)).reason, /recovery_required/);
    await assert.rejects(stages.prepare(root, ['unrelated.txt']), /requires apply recovery/);
    await assert.rejects(recoverStageTransaction(root, directory, baseline.slice().reverse()), /Invalid Relay apply journal/);

    faultSecond = false;
    faultRestore = false;
    await writeFile(first, 'unrelated edit after interruption');
    assert.deepEqual(await recover(), { status: 'interrupted', reason: 'recovery_drift', path: 'first.txt' });
    assert.equal(await readFile(first, 'utf8'), 'unrelated edit after interruption');
    await writeFile(first, 'first staged');
    assert.deepEqual(await recover(), { status: 'rolled_back' });
    assert.equal(await readFile(first, 'utf8'), 'first original');
    assert.equal(await readFile(second, 'utf8'), 'second original');
  } finally {
    mock.mock.restore();
  }

  const journal = join(directory, 'transaction', 'journal.json');
  const concurrentEdit = t.mock.method(files, 'rename', async (source, target) => {
    if (target === journal && JSON.parse(await readFile(source, 'utf8')).started === 2) {
      await writeFile(second, 'external edit before second publish');
    }
    return rename(source, target);
  });
  try {
    assert.deepEqual(await apply(), { status: 'rolled_back', reason: 'apply_failed' });
    assert.equal(await readFile(first, 'utf8'), 'first original');
    assert.equal(await readFile(second, 'utf8'), 'external edit before second publish');
  } finally {
    concurrentEdit.mock.restore();
  }

  const targetParent = join(root, 'new-directory');
  await mkdir(targetParent);
  const nested = await stages.prepare(root, ['new-directory/file.txt']);
  const nestedDirectory = dirname(nested.workspace);
  const { files: nestedBaseline } = JSON.parse(await readFile(join(nestedDirectory, 'stage.json'), 'utf8'));
  await writeFile(join(nested.workspace, 'new-directory', 'file.txt'), 'new file');
  await rmdir(targetParent);
  assert.deepEqual((await stages.inspect(root, nested.stage_id)).drifted, ['new-directory/file.txt']);
  assert.deepEqual(await applyStageTransaction(root, nestedDirectory, nested.workspace, nestedBaseline, []),
    { status: 'blocked', reason: 'missing_target_directory', path: 'new-directory/file.txt' });
  await assert.rejects(readFile(join(root, 'new-directory', 'file.txt')), { code: 'ENOENT' });

  if (process.platform === 'win32') {
    const readOnly = join(root, 'read-only.txt');
    await writeFile(readOnly, 'read-only original');
    await chmod(readOnly, 0o444);
    try {
      await assert.rejects(stages.prepare(root, ['read-only.txt']), /read-only Windows file/);
    } finally {
      await chmod(readOnly, 0o600);
    }
    await stages.prepare(root, ['read-only.txt']);
  }
  await writeFile(journal, 'invalid JSON');
  await assert.rejects(recover(), /Invalid Relay apply journal/);
});

test('Windows stage deletion retries transient locks and rechecks the original before retry',
  { skip: process.platform !== 'win32' }, async t => {
    const { root: fixtureRoot } = await createTempHomes(t, 'AgentDeck stage deletion ');
    const root = await realpath(fixtureRoot);
    const filename = 'delete.txt';
    const target = join(root, filename);
    const stages = new StagedRelayWorkspaces();
    let attempts = 0;
    let replaceDuringRetry = false;
    const mock = t.mock.method(files, 'unlink', async path => {
      if (path === target && ++attempts === 1) {
        if (replaceDuringRetry) await writeFile(target, 'edited while locked');
        throw Object.assign(new Error('Fixture lock'), { code: 'EBUSY' });
      }
      return unlink(path);
    });
    async function applyDeletion() {
      await writeFile(target, 'original');
      const { workspace } = await stages.prepare(root, [filename]);
      await unlink(join(workspace, filename));
      const directory = dirname(workspace);
      const { files: baseline } = JSON.parse(await readFile(join(directory, 'stage.json'), 'utf8'));
      return applyStageTransaction(root, directory, workspace, baseline, [filename]);
    }
    try {
      assert.deepEqual(await applyDeletion(), { status: 'applied', changed: 1 });
      assert.equal(attempts, 2);
      await assert.rejects(readFile(target), { code: 'ENOENT' });
      attempts = 0;
      replaceDuringRetry = true;
      assert.deepEqual(await applyDeletion(), { status: 'interrupted', reason: 'recovery_drift', path: filename });
      assert.equal(attempts, 1);
      assert.equal(await readFile(target, 'utf8'), 'edited while locked');
    } finally {
      mock.mock.restore();
    }
  });
