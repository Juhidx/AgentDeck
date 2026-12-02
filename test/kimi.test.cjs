const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdir, mkdtemp, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { parse } = require('smol-toml');

const cli = resolve(__dirname, '../dist/runtime/cli.js');

async function temporaryHomes(t) {
  const root = await mkdtemp(join(tmpdir(), "AgentDeck's Kimi Code test "));
  const env = { ...process.env, AGENTDECK_HOME: join(root, 'runtime'), KIMI_CODE_HOME: join(root, 'Kimi home'),
    FLEET_DIR: join(root, 'fleet'), CODEX_HOME: join(root, 'codex'), ANTIGRAVITY_HOME: join(root, 'antigravity') };
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(env.KIMI_CODE_HOME);
  return { env, config: join(env.KIMI_CODE_HOME, 'config.toml'), launcher: join(env.AGENTDECK_HOME, 'launcher.cjs') };
}

function run(program, args, env, input) {
  const result = spawnSync(program, args, { env, input, timeout: 8000, windowsHide: true, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

function cliCommand(env, ...args) {
  return run(process.execPath, [cli, ...args], env);
}

function cliJson(env, ...args) {
  const result = cliCommand(env, ...args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function hook(env, launcher, name, payload) {
  const input = typeof payload === 'string' ? payload : JSON.stringify({ hook_event_name: name, ...payload });
  const result = run(process.execPath, [launcher, 'hook', 'kimi', name], env, input);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
}

async function readConfig(path) {
  return parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}

test('previews and migrates Kimi TOML without rewriting unrelated settings, then rolls back exact bytes', async t => {
  const { env, config } = await temporaryHomes(t);
  const legacy = 'node "C:/Test User/frenemy/2.0.0/snitch/hooks/agent-beat.mjs" kimi done';
  const preserved = [
    '# Kimi fixture with a multiline value that looks like a hook',
    'default_model = "fixture-model"',
    'documentation = """',
    '[[hooks]]',
    'event = "Stop"',
    `command = '${legacy}'`,
    '"""',
    '',
    '[[hooks]]',
    'event = "PermissionRequest"',
    'matcher = "Shell"',
    'command = "preserve-user-hook"',
    '',
  ].join('\r\n');
  const otherSettings = '# Keep this section comment\r\n[providers.fixture]\r\napi_key = "fixture-private-value"\r\n';
  const initial = '\uFEFF' + preserved + `[[hooks]]\r\nevent = "Stop"\r\ncommand = ${JSON.stringify(legacy)}\r\n\r\n` + otherSettings;
  await writeFile(config, initial);
  const oldBytes = await readFile(config);
  const plan = cliJson(env, 'hooks', 'plan', 'kimi', '--replace-legacy');
  assert.equal(plan.path, config);
  assert.deepEqual(plan.legacy, [{ action: 'remove', event: 'Stop', owner: 'Frenemy' }]);
  assert.doesNotMatch(JSON.stringify(plan), /fixture-private-value/);
  assert.deepEqual(await readFile(config), oldBytes);
  await assert.rejects(stat(env.AGENTDECK_HOME), { code: 'ENOENT' });

  cliJson(env, 'runtime', 'install');
  assert.match(cliCommand(env, 'hooks', 'apply', 'kimi').stderr, /Recognized legacy hooks/);
  const applied = cliJson(env, 'hooks', 'apply', 'kimi', '--replace-legacy');
  const active = await readConfig(config);
  const output = await readFile(config, 'utf8');
  assert.ok(output.startsWith('\uFEFF' + preserved));
  assert.ok(output.includes(otherSettings));
  assert.equal(active.hooks.some(item => item.command === legacy), false);
  assert.deepEqual({ ...active.hooks[0] }, { event: 'PermissionRequest', matcher: 'Shell', command: 'preserve-user-hook' });
  assert.ok(active.hooks.some(item => item.event === 'PermissionResult'));
  assert.deepEqual(cliJson(env, 'hooks', 'apply', 'kimi').changes, []);
  const removed = cliJson(env, 'hooks', 'remove', 'kimi');
  assert.deepEqual((await readConfig(config)).hooks, [active.hooks[0]]);
  cliJson(env, 'hooks', 'rollback', 'kimi', removed.backup);
  cliJson(env, 'hooks', 'rollback', 'kimi', applied.backup);
  assert.deepEqual(await readFile(config), oldBytes);
});

test('accepts Kimi empty hook arrays and rejects malformed or unsupported edits before changing the file', async t => {
  const { env, config } = await temporaryHomes(t);
  cliJson(env, 'runtime', 'install');
  const empty = 'hooks = [] # Keep this note\n[features]\nenabled = true\n';
  await writeFile(config, empty);
  const applied = cliJson(env, 'hooks', 'apply', 'kimi');
  assert.equal((await readConfig(config)).features.enabled, true);
  assert.ok((await readFile(config, 'utf8')).includes('# Keep this note'));
  cliJson(env, 'hooks', 'rollback', 'kimi', applied.backup);
  assert.equal(await readFile(config, 'utf8'), empty);

  for (const [source, message] of [
    ['[[hooks]]\ncommand = [\n', /invalid TOML/],
    ['hooks = [{ event = "Stop", command = "keep-inline" }]\n', /could not be updated safely/],
  ]) {
    await writeFile(config, source);
    const failed = cliCommand(env, 'hooks', 'apply', 'kimi');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, message);
    assert.equal(await readFile(config, 'utf8'), source);
  }
  assert.equal(cliCommand(env, 'hooks', 'plan', 'kimi', '--workspace', env.KIMI_CODE_HOME).status, 2);
});

test('Kimi stable launcher produces live activity and deduplicated completion, failure and input alerts', async t => {
  const { env, config, launcher } = await temporaryHomes(t);
  cliJson(env, 'runtime', 'install');
  cliJson(env, 'hooks', 'apply', 'kimi');
  const hooks = (await readConfig(config)).hooks;
  const request = hooks.find(item => item.event === 'PermissionRequest');
  assert.deepEqual(Object.keys(request).sort(), ['command', 'event', 'timeout']);

  const parent = { session_id: 'kimi-parent', turn_id: 'kimi-turn', session_title: 'fixture private title', cwd: 'fixture private directory' };
  const tool = { ...parent, tool_call_id: 'tool-a', tool_input: { text: 'fixture private text' } };
  hook(env, launcher, 'TurnStarted', { ...parent, prompt: 'fixture private prompt' });
  const windows = process.platform === 'win32';
  const shell = windows ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/sh';
  const args = windows ? ['-NoProfile', '-NonInteractive', '-Command', request.command] : ['-c', request.command];
  const result = run(shell, args, env, JSON.stringify({ hook_event_name: 'PermissionRequest', ...tool }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  if (windows) {
    const cmd = join(process.env.SystemRoot, 'System32', 'cmd.exe');
    const cmdResult = run(cmd, ['/d', '/c', request.command], env, JSON.stringify({ hook_event_name: 'PermissionRequest', ...tool }));
    assert.equal(cmdResult.status, 0, cmdResult.stderr);
    assert.equal(cmdResult.stdout, '');
  }
  assert.equal(cliJson(env, 'sessions')[0].status, 'waiting');
  hook(env, launcher, 'PermissionRequest', tool);
  hook(env, launcher, 'PermissionResult', tool);
  assert.equal(cliJson(env, 'sessions')[0].status, 'active');
  hook(env, launcher, 'SubagentStart', { ...parent, agent_id: 'kimi-child' });
  hook(env, launcher, 'SubagentStop', { ...parent, agent_id: 'kimi-child' });
  hook(env, launcher, 'Stop', parent);
  hook(env, launcher, 'Stop', parent);
  hook(env, launcher, 'StopFailure', { ...parent, session_id: 'kimi-error', error_message: 'fixture private error' });
  hook(env, launcher, 'Interrupt', { ...parent, session_id: 'kimi-cancel' });
  hook(env, launcher, 'Stop', '{malformed');

  const rows = cliJson(env, 'sessions');
  assert.equal(rows.find(row => row.sessionId === 'kimi-parent').status, 'finished');
  assert.equal(rows.find(row => row.sessionId === 'kimi-error').status, 'failed');
  assert.equal(rows.find(row => row.sessionId === 'kimi-cancel').status, 'interrupted');
  assert.equal(rows.find(row => row.sessionId === 'kimi-child').parentSessionId, 'kimi-parent');
  const { history } = cliJson(env, 'alerts');
  assert.deepEqual(history.map(record => record.category).sort(), ['completion', 'completion', 'failure', 'input']);
  assert.ok(history.every(record => record.event.provider === 'kimi'));
  assert.doesNotMatch(JSON.stringify(cliJson(env, 'events')), /fixture private/);
});
