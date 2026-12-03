const assert = require('node:assert/strict');
const { mkdir, readFile, readdir, realpath, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { installRuntime, launcherPath } = require('../dist/runtime/install');
const { parse } = require('smol-toml');
const { createTempHomes, runCli } = require('./helpers/fixture.cjs');

const cli = join(__dirname, '../dist/runtime/cli.js');

test('Codex MCP cutover preserves user config, backs up exact bytes, and rolls back only an unchanged revision', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck MCP cutover ');
  const { node } = await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const launcher = launcherPath(env.AGENTDECK_HOME);
  const canonicalLauncher = launcherPath(await realpath(env.AGENTDECK_HOME));
  const path = join(env.CODEX_HOME, 'config.toml');
  await mkdir(env.CODEX_HOME, { recursive: true });
  const legacy = route => JSON.stringify(join(root, 'frenemy', '2.0.0', 'tools', `ask-${route}-mcp.mjs`));
  const fixture = [
    '# Codex settings outside the migration', 'large = 9007199254740993', 'model = "fixture"',
    '[mcp_servers."claude"]', 'command = "node"', `args = [${legacy('claude')}]`, 'enabled = false',
    '[mcp_servers.claude.env]', 'PATH = "fixture-path"', 'PRIVATE_VALUE = "private-fixture"',
    '', '# Keep the user entry and its comment', '[mcp_servers.notes]', 'url = "https://fixture.invalid/mcp"',
    '[mcp_servers.kimi]', 'command = "node"', `args = [${legacy('kimi')}]`, '',
  ].join('\r\n');
  const source = '\uFEFF' + fixture;
  await writeFile(path, source);
  const command = (...args) => runCli(launcher, env, ['mcp', ...args]);
  function successful(...args) {
    const result = command(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /private-fixture|fixture-path/);
    return JSON.parse(result.stdout);
  }
  const readConfig = () => readFile(path, 'utf8');

  const preview = successful('plan', 'codex');
  assert.deepEqual(preview.legacy, ['claude']);
  assert.deepEqual(preview.unavailable, ['agy', 'kimi']);
  assert.deepEqual(preview.changes, [{ name: 'copilot', action: 'add' }]);
  assert.equal(await readConfig(), source);
  await assert.rejects(readdir(join(env.AGENTDECK_HOME, 'mcp-backups')), { code: 'ENOENT' });
  const denied = command('apply', 'codex');
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /--replace-legacy/);
  assert.equal(await readConfig(), source);

  const appliedResult = runCli(cli, env, ['mcp', 'apply', 'codex', '--replace-legacy']);
  assert.equal(appliedResult.status, 0, appliedResult.stderr);
  assert.doesNotMatch(appliedResult.stdout, /private-fixture|fixture-path/);
  const applied = JSON.parse(appliedResult.stdout);
  assert.deepEqual(applied.changes, [{ name: 'claude', action: 'replace' }, { name: 'copilot', action: 'add' }]);
  const migrated = await readConfig();
  assert.ok(migrated.startsWith('\uFEFF'));
  assert.match(migrated, /# Keep the user entry and its comment\r\n\[mcp_servers.notes\]\r\nurl = "https:\/\/fixture.invalid\/mcp"/);
  const { mcp_servers: servers, large } = parse(migrated.slice(1), { integersAsBigInt: true });
  assert.equal(large, 9007199254740993n);
  assert.equal(servers.claude.command, node);
  assert.deepEqual(servers.claude.args, [canonicalLauncher, 'mcp', 'claude']);
  assert.equal(servers.claude.enabled, false);
  assert.equal(servers.claude.env.PRIVATE_VALUE, 'private-fixture');
  assert.deepEqual(servers.copilot.args, [canonicalLauncher, 'mcp', 'copilot']);
  assert.deepEqual(servers.kimi.args, [JSON.parse(legacy('kimi'))]);
  const repeat = successful('apply', 'codex', '--replace-legacy');
  assert.deepEqual(repeat.changes, []);
  assert.equal(repeat.backup, undefined);
  assert.equal(await readConfig(), migrated);

  const removed = successful('remove', 'codex');
  assert.deepEqual(removed.changes, [{ name: 'claude', action: 'remove' }, { name: 'copilot', action: 'remove' }]);
  const afterRemoval = parse((await readConfig()).slice(1), { integersAsBigInt: true });
  assert.deepEqual(Object.keys(afterRemoval.mcp_servers), ['notes', 'kimi']);
  const drift = command('rollback', 'codex', applied.backup);
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /changed after this backup/);
  successful('rollback', 'codex', removed.backup);
  assert.equal(await readConfig(), migrated);
  successful('rollback', 'codex', applied.backup);
  assert.equal(await readConfig(), source);
});

test('Codex MCP preserves colliding servers and refuses an unsafe TOML layout', async t => {
  const { env } = await createTempHomes(t);
  await installRuntime(process.execPath, env.AGENTDECK_HOME);
  await mkdir(env.CODEX_HOME, { recursive: true });
  const path = join(env.CODEX_HOME, 'config.toml');
  const command = (...args) => runCli(cli, env, ['mcp', ...args]);
  await writeFile(path, '[mcp_servers.claude]\ncommand = "node"\nargs = ["/elsewhere/ask-claude-mcp.mjs"]\n');
  const apply = command('apply', 'codex', '--replace-legacy');
  assert.equal(apply.status, 0, apply.stderr);
  assert.deepEqual(JSON.parse(apply.stdout).conflicts, ['claude']);
  const content = parse(await readFile(path, 'utf8'));
  assert.deepEqual(content.mcp_servers.claude.args, ['/elsewhere/ask-claude-mcp.mjs']);
  const inline = 'mcp_servers = { notes = { url = "https://fixture.invalid/mcp" } }\n';
  await writeFile(path, inline);
  const unsafe = command('apply', 'codex');
  assert.equal(unsafe.status, 1);
  assert.match(unsafe.stderr, /could not be edited safely/);
  assert.equal(await readFile(path, 'utf8'), inline);
});
