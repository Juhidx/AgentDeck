const assert = require('node:assert/strict');
const { mkdir, readFile, readdir, realpath, symlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { installRuntime, launcherPath } = require('../dist/runtime/install');
const { relayRouteNames } = require('../dist/shared/relay');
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
  const prelude = [
    '# Codex settings outside the migration', 'large = 9007199254740993', 'model = "fixture"',
    'instructions = """', '[mcp_servers.claude]', 'escaped quotes: ' + '\\' + '"""', 'end""""',
    "literal = '''", '[mcp_servers.copilot]', "'''", 'empty = """"""',
  ].join('\r\n') + '\r\n';
  const fixture = [
    '[mcp_servers."claude"]', 'command = "node"', `args = [${legacy('claude')}]`, 'enabled = false',
    'fixture_values = [', '  ["value # stays in the array"]', ']',
    '[mcp_servers.claude.env]', 'PATH = "fixture-path"', 'PRIVATE_VALUE = "private-fixture"',
    '', '# Keep the user entry and its comment', '[mcp_servers.notes]', 'url = "https://fixture.invalid/mcp"',
    '[mcp_servers.kimi]', 'command = "node"', `args = [${legacy('kimi')}]`, '',
    '[mcp_servers.agy]', 'command = "node"', `args = [${legacy('agy')}]`, '',
  ].join('\r\n');
  const source = '\uFEFF' + prelude + fixture;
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
  assert.deepEqual(preview.retainedLegacy, ['agy', 'kimi']);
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
  assert.deepEqual(applied.retainedLegacy, ['agy', 'kimi']);
  const migrated = await readConfig();
  assert.ok(migrated.startsWith('\uFEFF' + prelude));
  assert.match(migrated, /# Keep the user entry and its comment\r\n\[mcp_servers.notes\]\r\nurl = "https:\/\/fixture.invalid\/mcp"/);
  const { mcp_servers: servers, large } = parse(migrated.slice(1), { integersAsBigInt: true });
  assert.equal(large, 9007199254740993n);
  assert.equal(servers.claude.command, node);
  assert.deepEqual(servers.claude.args, [canonicalLauncher, 'mcp', 'claude']);
  assert.equal(servers.claude.enabled, false);
  assert.deepEqual(servers.claude.fixture_values, [['value # stays in the array']]);
  assert.equal(servers.claude.env.PRIVATE_VALUE, 'private-fixture');
  assert.deepEqual(servers.copilot.args, [canonicalLauncher, 'mcp', 'copilot']);
  assert.deepEqual(servers.kimi.args, [JSON.parse(legacy('kimi'))]);
  assert.deepEqual(servers.agy.args, [JSON.parse(legacy('agy'))]);
  const repeat = successful('apply', 'codex');
  assert.deepEqual(repeat.changes, []);
  assert.deepEqual(repeat.retainedLegacy, ['agy', 'kimi']);
  assert.equal(repeat.backup, undefined);
  assert.equal(await readConfig(), migrated);

  const removed = successful('remove', 'codex');
  assert.deepEqual(removed.changes, [{ name: 'claude', action: 'remove' }, { name: 'copilot', action: 'remove' }]);
  const pruned = await readConfig();
  assert.ok(pruned.startsWith('\uFEFF' + prelude));
  const afterRemoval = parse(pruned.slice(1), { integersAsBigInt: true });
  assert.deepEqual(Object.keys(afterRemoval.mcp_servers), ['notes', 'kimi', 'agy']);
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

test('JSON driver cutover preserves user values and makes reversible edits through the launcher', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck JSON MCP ');
  env.COPILOT_HOME = join(root, 'copilot profile');
  await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const launcher = launcherPath(env.AGENTDECK_HOME);
  const defaultClaude = runCli(launcher, { ...env, CLAUDE_CONFIG_DIR: ' , , ' }, ['mcp', 'plan', 'claude']);
  assert.equal(defaultClaude.status, 0, defaultClaude.stderr);
  assert.equal(JSON.parse(defaultClaude.stdout).path, join(root, '.claude.json'));
  const canonicalLauncher = launcherPath(await realpath(env.AGENTDECK_HOME));
  const profiles = [
    { driver: 'claude', home: env.CLAUDE_CONFIG_DIR, filename: '.claude.json', peer: 'copilot', type: 'stdio' },
    { driver: 'agy', home: env.ANTIGRAVITY_CONFIG_DIR, filename: 'mcp_config.json', peer: 'copilot' },
    { driver: 'copilot', home: env.COPILOT_HOME, filename: 'mcp-config.json', peer: 'claude', type: 'local' },
    { driver: 'kimi', home: env.KIMI_CODE_HOME, filename: 'mcp.json', peer: 'copilot' },
  ];
  for (const { driver, home, filename, peer, type } of profiles) {
    const path = join(home, filename);
    await mkdir(home, { recursive: true });
    const legacy = JSON.stringify(join(root, 'frenemy', '2.0.0', 'tools', 'ask-codex-mcp.mjs'));
    const source = '\uFEFF' + [
      '{', '  "counter": 9007199254740993,', '  "mcpServers": {',
      `    "codex": {"command":"node","args":[${legacy}],"env":{"TOKEN":"private-fixture"},"limit":9007199254740995,"tools":["ask_codex"]},`,
      '    "notes": {"url":"https://fixture.invalid/mcp","max":9007199254740997}', '  }', '}', '',
    ].join('\r\n');
    await writeFile(path, source);
    const run = (...args) => runCli(launcher, env, ['mcp', ...args]);
    const call = (mode, ...args) => {
      const result = run(mode, driver, ...args);
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /private-fixture/);
      return JSON.parse(result.stdout);
    };
    const preview = call('plan', '--replace-legacy');
    assert.deepEqual(preview.legacy, ['codex']);
    const planned = [...preview.changes.map(change => change.name), ...preview.unavailable].sort();
    assert.deepEqual(planned, relayRouteNames.filter(route => route !== driver).sort());
    assert.equal(await readFile(path, 'utf8'), source);
    assert.equal(run('apply', driver).status, 1);
    assert.equal(await readFile(path, 'utf8'), source);
    const applied = call('apply', '--replace-legacy');
    const migrated = await readFile(path, 'utf8');
    assert.ok(migrated.startsWith('\uFEFF'));
    for (const digits of ['9007199254740993', '9007199254740995', '9007199254740997']) assert.ok(migrated.includes(digits));
    const { mcpServers: servers } = JSON.parse(migrated.slice(1));
    assert.deepEqual(servers.codex.args, [canonicalLauncher, 'mcp', 'codex']);
    assert.equal(servers.codex.env.TOKEN, 'private-fixture');
    assert.deepEqual(servers.codex.tools, ['ask_codex']);
    assert.equal(servers[peer].type, type);
    if (driver === 'copilot') assert.deepEqual(servers[peer].tools, ['*']);
    assert.equal(call('apply').backup, undefined);
    assert.equal(await readFile(path, 'utf8'), migrated);
    const removed = call('remove');
    assert.deepEqual(removed.changes.map(change => change.name).sort(), applied.changes.map(change => change.name).sort());
    assert.deepEqual(Object.keys(JSON.parse((await readFile(path, 'utf8')).slice(1)).mcpServers), ['notes']);
    call('rollback', removed.backup);
    call('rollback', applied.backup);
    assert.equal(await readFile(path, 'utf8'), source);
  }
});

test('MCP apply repairs recognized launcher aliases and fills missing driver defaults', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck MCP repair ');
  const { node } = await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const canonicalHome = await realpath(env.AGENTDECK_HOME);
  const alias = join(root, 'runtime alias');
  await symlink(canonicalHome, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const canonicalLauncher = launcherPath(canonicalHome);
  const path = join(env.COPILOT_HOME, 'mcp-config.json');
  await mkdir(env.COPILOT_HOME, { recursive: true });
  const codex = { command: node, args: [launcherPath(alias), 'mcp', 'codex'], env: { EXAMPLE: 'fixture' } };
  const claude = { command: node, args: [canonicalLauncher, 'mcp', 'claude'], tools: ['ask_claude'] };
  const notes = { url: 'https://fixture.invalid/mcp' };
  const source = JSON.stringify({ mcpServers: { codex, claude, notes } });
  await writeFile(path, source);
  const command = mode => {
    const result = runCli(cli, { ...env, AGENTDECK_HOME: alias }, ['mcp', mode, 'copilot']);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const changes = [{ name: 'codex', action: 'replace' }, { name: 'claude', action: 'replace' }];
  assert.deepEqual(command('plan').changes, changes);
  assert.equal(await readFile(path, 'utf8'), source);
  assert.deepEqual(command('apply').changes, changes);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).mcpServers, {
    codex: { ...codex, args: [canonicalLauncher, 'mcp', 'codex'], type: 'local', tools: ['*'] },
    claude: { ...claude, type: 'local' },
    notes,
  });
  const repeated = command('apply');
  assert.deepEqual(repeated.changes, []);
  assert.equal(repeated.backup, undefined);
});

test('JSON MCP migration rejects duplicate entries and preserves same-name remote transports', async t => {
  const { root, env } = await createTempHomes(t);
  await installRuntime(process.execPath, env.AGENTDECK_HOME);
  await mkdir(env.KIMI_CODE_HOME, { recursive: true });
  const path = join(env.KIMI_CODE_HOME, 'mcp.json');
  const duplicate = '{"mcpServers":{"notes":{},"notes":{"url":"https://fixture.invalid"}}}';
  await writeFile(path, duplicate);
  const apply = () => runCli(cli, env, ['mcp', 'apply', 'kimi', '--replace-legacy']);
  const denied = apply();
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /duplicate keys/);
  assert.equal(await readFile(path, 'utf8'), duplicate);
  const codex = { type: 'http', url: 'https://fixture.invalid', command: 'node',
    args: [join(root, 'frenemy', '2.0.0', 'tools', 'ask-codex-mcp.mjs')] };
  await writeFile(path, JSON.stringify({ mcpServers: { codex } }));
  const result = apply();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).conflicts, ['codex']);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).mcpServers.codex, codex);
});
