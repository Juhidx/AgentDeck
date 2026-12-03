const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { basename, join } = require('node:path');
const { test } = require('node:test');
const { defaultHookMigrationService } = require('../dist/runtime/hooks/config');
const { installRuntime } = require('../dist/runtime/install');
const { recentEvents, storeEvent } = require('../dist/runtime/event-store');
const { tempDirectory, withEnvOverrides } = require('./helpers/fixture.cjs');
const { workspace, temporaryHomes, run, success, readJson } = require('./helpers/hooks.cjs');

test('runtime install and extension sync repair corrupt installation pointers with three private copies', async t => {
  const { env } = await temporaryHomes(t);
  const { syncInstalledRuntime } = require('../dist/runtime/install');
  const runtime = join(env.AGENTDECK_HOME, 'runtime');
  const pointer = join(runtime, 'current.json');
  const initial = success(run(env, 'runtime', 'install'));
  const releases = join(runtime, 'releases');
  const staleStage = join(releases, '.staged-A123bc');
  const freshStage = join(releases, '.staged-B123cd');
  const linkedStage = join(releases, '.staged-C123de');
  const linkedTarget = join(env.AGENTDECK_HOME, 'external-stage-target');
  const staleTemp = join(runtime, '.agentdeck-00000000-0000-4000-8000-000000000001.tmp');
  const eventTempDir = join(env.AGENTDECK_HOME, '.tmp');
  const staleEventTemp = join(eventTempDir, basename(staleTemp));
  const unrelated = join(runtime, '.agentdeck-user.tmp');
  await Promise.all([staleStage, freshStage, eventTempDir, linkedTarget].map(path => fs.mkdir(path)));
  const release = join(releases, initial.release);
  await fs.symlink(linkedTarget, linkedStage, process.platform === 'win32' ? 'junction' : 'dir');
  await Promise.all([staleTemp, staleEventTemp, unrelated].map(path => fs.writeFile(path, 'fixture')));
  const stale = new Date(Date.now() - 48 * 60 * 60 * 1000);
  await Promise.all([staleTemp, staleEventTemp, staleStage, unrelated, linkedTarget].map(path => fs.utimes(path, stale, stale)));
  if (process.platform !== 'win32') await fs.lutimes(linkedStage, stale, stale);
  const damaged = ['broken JSON', '{"release":"invalid"}', '[]', 'null'];
  for (const [index, content] of damaged.entries()) {
    await fs.writeFile(pointer, content);
    const repaired = index === 0 ? await syncInstalledRuntime(env.AGENTDECK_HOME) : success(run(env, 'runtime', 'install'));
    assert.deepEqual(repaired, initial);
    assert.deepEqual(await readJson(pointer), initial);
  }
  const copies = (await fs.readdir(runtime)).filter(name => /^current\.json\.corrupt-\d+$/.test(name)).sort();
  for (const path of [staleTemp, staleEventTemp, staleStage]) await assert.rejects(fs.lstat(path), { code: 'ENOENT' });
  for (const path of [freshStage, unrelated, linkedStage, linkedTarget, release]) await fs.lstat(path);
  assert.equal((await fs.lstat(linkedStage)).isSymbolicLink(), true);
  assert.deepEqual(await Promise.all(copies.map(name => fs.readFile(join(runtime, name), 'utf8'))), damaged.slice(1));
  if (process.platform !== 'win32') {
    for (const name of copies) assert.equal((await fs.stat(join(runtime, name))).mode & 0o077, 0);
  }
});

test('keeps the launcher and registered command usable through a runtime upgrade', async t => {
  const { home, env, launcher } = await temporaryHomes(t);
  const original = success(run(env, 'runtime', 'install'));
  success(run(env, 'hooks', 'apply', 'claude'));
  const config = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const configBefore = await fs.readFile(config);
  const launcherBefore = await fs.stat(launcher);

  const upgrade = join(home, 'new extension');
  for (const directory of ['runtime', 'shared']) {
    await fs.cp(join(workspace, 'dist', directory), join(upgrade, 'dist', directory), { recursive: true });
  }
  await fs.copyFile(join(workspace, 'LICENSE'), join(upgrade, 'LICENSE.txt'));
  await fs.copyFile(join(workspace, 'THIRD-PARTY-NOTICES.md'), join(upgrade, 'THIRD-PARTY-NOTICES.md'));
  await fs.writeFile(join(upgrade, 'package.json'), '{"version":"0.2.0"}');
  const install = spawnSync(process.execPath, [join(upgrade, 'dist', 'runtime', 'cli.js'), 'runtime', 'install'], {
    env, encoding: 'utf8', timeout: 8000,
  });
  assert.notEqual(success(install).release, original.release);
  assert.equal((await fs.stat(launcher)).mtimeMs, launcherBefore.mtimeMs);
  assert.deepEqual(await fs.readFile(config), configBefore);

  const expired = join(env.AGENTDECK_HOME, 'runtime', 'releases', '0'.repeat(64));
  await fs.mkdir(expired);
  const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await fs.utimes(expired, oldTime, oldTime);
  await fs.appendFile(join(upgrade, 'dist', 'runtime', 'launcher.js'), '\n// Updated launcher fixture.\n');
  const installModule = join(upgrade, 'dist', 'runtime', 'install.js');
  const synchronize = spawnSync(process.execPath, ['-e', 'require(process.argv[1]).syncInstalledRuntime().catch(error => { console.error(error); process.exitCode = 1; })', installModule], {
    env, encoding: 'utf8', timeout: 8000,
  });
  assert.equal(synchronize.status, 0, synchronize.stderr);
  assert.match(await fs.readFile(launcher, 'utf8'), /Updated launcher fixture/);
  assert.deepEqual(await fs.readFile(config), configBefore);
  await assert.rejects(fs.stat(expired), { code: 'ENOENT' });
  await fs.rm(upgrade, { recursive: true });

  const version = spawnSync(process.execPath, [launcher, '--version'], { env, encoding: 'utf8', timeout: 8000 });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), '0.2.0');
});

test('restricted hard links fall back for the launcher, backups, configs, and deduplicated events', async t => {
  const { env, launcher } = await temporaryHomes(t);
  withEnvOverrides(t, env);
  const denied = t.mock.method(fs, 'link', async () => {
    throw Object.assign(new Error('hard links denied'), { code: 'EPERM' });
  });
  await installRuntime(process.execPath);
  assert.ok((await fs.stat(launcher)).isFile());
  const applied = await defaultHookMigrationService.configure('codex', 'apply');
  assert.ok(await readJson(join(env.AGENTDECK_HOME, 'hook-backups', `${applied.backup}.json`)));
  assert.ok((await readJson(join(env.CODEX_HOME, 'hooks.json'))).hooks.Stop);

  const event = { provider: 'codex', sourceEvent: 'Stop', kind: 'agent.finished',
    sessionId: 'fixture', turnId: 'turn', occurredAt: new Date().toISOString() };
  await Promise.all([storeEvent(event), storeEvent(event)]);
  assert.deepEqual(await recentEvents(), [event]);
  assert.ok(denied.mock.callCount() >= 5);
});

test('runtime sync bootstraps a clean home with standalone Node on PATH', async t => {
  const { dirname, delimiter } = require('node:path');
  const { syncInstalledRuntime, installedRuntime, launcherPath } = require('../dist/runtime/install');
  const home = await tempDirectory(t, 'AgentDeck runtime setup ');

  const realNode = process.execPath;
  const originalPath = process.env.PATH;
  t.after(() => {
    process.execPath = realNode;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  process.execPath = join(home, 'Code.exe');
  process.env.PATH = join(home, 'empty');
  assert.equal(await syncInstalledRuntime(home), null);
  assert.equal(await installedRuntime(home), null);

  process.env.PATH = [dirname(realNode), process.env.PATH].join(delimiter);
  const runtime = await syncInstalledRuntime(home);
  assert.equal(runtime.node, realNode);
  assert.deepEqual(await installedRuntime(home), runtime);
  assert.ok((await fs.readFile(launcherPath(home), 'utf8')).includes('current.json'));
  assert.deepEqual(await syncInstalledRuntime(home), runtime);
});
