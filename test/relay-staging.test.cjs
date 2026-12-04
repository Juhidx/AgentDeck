const assert = require('node:assert/strict');
const { chmod, mkdir, readFile, readdir, realpath, symlink, unlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { installRuntime, launcherPath } = require('../dist/runtime/install');
const { StagedRelayWorkspaces } = require('../dist/runtime/relay/staged-workspaces');
const { createTempHomes, runCli } = require('./helpers/fixture.cjs');

test('the installed CLI stages exact files and reports scope violations and original drift without applying', async t => {
  const { env, root } = await createTempHomes(t, 'AgentDeck isolated workspace ');
  const workspace = await realpath(root);
  const source = join(workspace, 'src', 'selected.txt');
  await mkdir(join(workspace, 'src'));
  await writeFile(source, 'original');
  await writeFile(join(workspace, 'src', 'unrelated.txt'), 'private unrelated text');
  await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const relay = (mode, ...args) => runCli(launcherPath(env.AGENTDECK_HOME), env, ['relay', mode, workspace, ...args]);
  function result(mode, expectedExit, ...args) {
    const response = relay(mode, ...args);
    assert.equal(response.status, expectedExit, response.stderr);
    return JSON.parse(response.stdout);
  }
  const staged = result('stage', 0, 'src/selected.txt', 'new-folder/new.txt');
  const id = staged.stage_id;
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.deepEqual(staged.allowed_files, ['src/selected.txt', 'new-folder/new.txt']);
  assert.deepEqual(await readdir(join(staged.workspace, 'src')), ['selected.txt']);
  assert.equal(await readFile(join(staged.workspace, 'src', 'selected.txt'), 'utf8'), 'original');
  assert.deepEqual(result('inspect-stage', 0, id), { stage_id: id, status: 'staged', updated: [], missing: [], drifted: [] });
  const overlap = relay('stage', 'src/selected.txt');
  assert.equal(overlap.status, 1);
  assert.match(overlap.stderr, /overlaps active Relay stage/);
  assert.match(relay('stage', 'SRC/Selected.txt').stderr, /overlaps active Relay stage/);
  const independent = result('stage', 0, 'src/unrelated.txt');
  result('abandon-stage', 0, independent.stage_id);

  await unlink(join(staged.workspace, 'src', 'selected.txt'));
  await writeFile(join(staged.workspace, 'new-folder', 'new.txt'), 'new file');
  assert.deepEqual(result('inspect-stage', 0, id), {
    stage_id: id, status: 'staged', updated: ['new-folder/new.txt'], missing: ['src/selected.txt'], drifted: [],
  });
  if (process.platform !== 'win32') {
    await chmod(source, 0o700);
    assert.deepEqual(result('inspect-stage', 1, id).drifted, ['src/selected.txt']);
  }
  await writeFile(source, 'user edit');
  assert.deepEqual(result('inspect-stage', 1, id).drifted, ['src/selected.txt']);
  await writeFile(join(staged.workspace, 'extra.txt'), 'unexpected file');
  assert.deepEqual(result('inspect-stage', 1, id), { stage_id: id, status: 'scope_rejected' });
  assert.equal(await readFile(source, 'utf8'), 'user edit');
  const abandoned = result('abandon-stage', 0, id);
  assert.equal(abandoned.status, 'abandoned');
  assert.equal(abandoned.cleanup_pending, false);
  await assert.rejects(readdir(staged.workspace), { code: 'ENOENT' });
  result('abandon-stage', 0, result('stage', 0, 'src/selected.txt').stage_id);
});

test('staging rejects traversal, path aliases and symlinked parents and serializes overlapping claims', async t => {
  const { root } = await createTempHomes(t, 'AgentDeck staging scope ');
  const workspace = join(root, 'workspace');
  const external = join(root, 'outside');
  await Promise.all([mkdir(workspace), mkdir(external)]);
  await writeFile(join(external, 'outside.txt'), 'outside scope');
  await symlink(external, join(workspace, 'redirect'), 'junction');
  const stages = new StagedRelayWorkspaces();
  for (const path of ['../outside/outside.txt', 'x/../y', '/absolute', 'x.txt:stream', 'CON.txt',
    'file.txt.', '.worker-state/file', 'redirect/outside.txt']) {
    await assert.rejects(stages.prepare(workspace, [path]), /Relay .*(?:paths|directories)/);
  }
  await assert.rejects(stages.prepare(workspace, ['new/parent', 'new/parent/file']), /paths overlap/);
  await assert.rejects(stages.prepare(workspace, ['New/a', 'new/b']), /directory aliases overlap/);
  const outcomes = await Promise.allSettled([
    stages.prepare(workspace, ['new.txt']),
    stages.prepare(workspace, ['new.txt']),
  ]);
  const accepted = outcomes.find(outcome => outcome.status === 'fulfilled');
  const refused = outcomes.find(outcome => outcome.status === 'rejected');
  assert.ok(accepted);
  assert.match(refused.reason.message, /overlaps active Relay stage/);
  await stages.abandon(workspace, accepted.value.stage_id);
  assert.equal(await readFile(join(external, 'outside.txt'), 'utf8'), 'outside scope');
});
