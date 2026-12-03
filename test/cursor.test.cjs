const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { mkdir, mkdtemp, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, parse, resolve } = require('node:path');
const { test } = require('node:test');

const cli = resolve(__dirname, '../dist/runtime/cli.js');

async function temporaryHomes(t) {
  const home = await mkdtemp(join(tmpdir(), "AgentDeck's Cursor test "));
  const env = { ...process.env, AGENTDECK_HOME: join(home, 'runtime'), CURSOR_HOME: join(home, 'cursor'),
    FLEET_DIR: join(home, 'fleet'), CODEX_HOME: join(home, 'codex'), ANTIGRAVITY_HOME: join(home, 'antigravity') };
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, env, launcher: join(env.AGENTDECK_HOME, 'launcher.cjs') };
}

function run(program, args, env, input) {
  const result = spawnSync(program, args, { env, input, encoding: 'utf8', timeout: 8000, windowsHide: true });
  assert.ifError(result.error);
  return result;
}

function command(env, ...args) {
  return run(process.execPath, [cli, ...args], env);
}

function jsonCommand(env, ...args) {
  const result = command(env, ...args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function hook(launcher, env, event, payload) {
  const input = typeof payload === 'string' ? payload : JSON.stringify({ ...payload, hook_event_name: event });
  const result = run(process.execPath, [launcher, 'hook', 'cursor', event], env, input);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout.trim();
}

test('Cursor previews user and workspace scopes without writing or replacing unrelated flat handlers', async t => {
  const { home, env } = await temporaryHomes(t);
  const workspace = join(home, 'project with spaces');
  const directory = join(workspace, '.cursor');
  const file = join(directory, 'hooks.json');
  await mkdir(directory, { recursive: true });
  await mkdir(env.CURSOR_HOME);
  const homeFile = join(env.CURSOR_HOME, 'hooks.json');
  const global = '{"version":1,"hooks":{"stop":[{"command":"separate global hook"}]}}';
  await writeFile(homeFile, global);

  const legacyPath = join(home, 'kamalpulaparthi.notifier-0.3.1', 'bin', 'notifier.js');
  const notifier = { type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(legacyPath)} dispatch cursor` };
  const approval = { command: './user-approval.ps1', matcher: 'git push', failClosed: true };
  const custom = { type: 'prompt', prompt: 'Keep this original prompt' };
  const baseline = { version: 1, description: 'fixture', hooks: {
    beforeShellExecution: [approval, notifier], stop: [custom, notifier], afterAgentResponse: [notifier],
    afterFileEdit: [{ command: './format' }],
  } };
  const original = JSON.stringify(baseline);
  await writeFile(file, original);
  const args = ['--workspace', workspace];
  assert.equal(jsonCommand(env, 'hooks', 'plan', 'cursor').path, homeFile);
  const plan = jsonCommand(env, 'hooks', 'plan', 'cursor', ...args, '--replace-legacy');
  assert.equal(plan.path, file);
  assert.equal(plan.legacy.length, 3);
  assert.equal(await readFile(file, 'utf8'), original);
  await assert.rejects(stat(env.AGENTDECK_HOME), { code: 'ENOENT' });

  jsonCommand(env, 'runtime', 'install');
  assert.match(command(env, 'hooks', 'apply', 'cursor', ...args).stderr, /Recognized legacy hooks/);
  const installed = jsonCommand(env, 'hooks', 'apply', 'cursor', '--replace-legacy', ...args);
  const config = await readJson(file);
  assert.equal(config.version, 1);
  assert.deepEqual(config.hooks.beforeShellExecution, [approval]);
  assert.equal(config.hooks.beforeMCPExecution, undefined);
  assert.equal(config.hooks.afterAgentResponse, undefined);
  assert.deepEqual(config.hooks.afterFileEdit, baseline.hooks.afterFileEdit);
  assert.deepEqual(config.hooks.stop[0], custom);
  assert.equal(config.hooks.stop[1].failClosed, false);
  assert.equal(config.hooks.stop[1].hooks, undefined);
  assert.deepEqual(jsonCommand(env, 'hooks', 'apply', 'cursor', ...args).changes, []);

  const removed = jsonCommand(env, 'hooks', 'remove', 'cursor', ...args);
  assert.deepEqual((await readJson(file)).hooks, {
    beforeShellExecution: [approval], stop: [custom], afterFileEdit: baseline.hooks.afterFileEdit,
  });
  assert.equal(command(env, 'hooks', 'rollback', 'cursor', removed.backup).status, 1);
  jsonCommand(env, 'hooks', 'rollback', 'cursor', removed.backup, ...args);
  jsonCommand(env, 'hooks', 'rollback', 'cursor', ...args, installed.backup);
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal(await readFile(homeFile, 'utf8'), global);
});

test('Cursor creates a versioned home config and rejects unknown versions and unintended workspace targets', async t => {
  const { home, env } = await temporaryHomes(t);
  jsonCommand(env, 'runtime', 'install');
  const homeFile = join(env.CURSOR_HOME, 'hooks.json');
  const applied = jsonCommand(env, 'hooks', 'apply', 'cursor');
  assert.equal((await readJson(homeFile)).version, 1);
  jsonCommand(env, 'hooks', 'rollback', 'cursor', applied.backup);
  await assert.rejects(stat(homeFile), { code: 'ENOENT' });
  const futureVersion = '{"version":2,"hooks":{"stop":[{"command":"another hook"}]}}';
  await writeFile(homeFile, futureVersion);
  assert.match(command(env, 'hooks', 'apply', 'cursor').stderr, /schema version 1/);
  assert.equal(await readFile(homeFile, 'utf8'), futureVersion);
  const missingWorkspace = join(home, 'does not exist');
  assert.match(command(env, 'hooks', 'apply', 'cursor', '--workspace', missingWorkspace).stderr, /existing directory/);
  await assert.rejects(stat(missingWorkspace), { code: 'ENOENT' });
  assert.equal(command(env, 'hooks', 'plan', 'cursor', '--workspace', parse(home).root).status, 1);
  assert.equal(command(env, 'hooks', 'plan', 'codex', '--workspace', home).status, 2);
});

test('Cursor hook commands reply neutrally and produce deduplicated activity, completions and failures', async t => {
  const { env, launcher } = await temporaryHomes(t);
  jsonCommand(env, 'runtime', 'install');
  jsonCommand(env, 'hooks', 'apply', 'cursor');
  const { hooks } = await readJson(join(env.CURSOR_HOME, 'hooks.json'));
  const windows = process.platform === 'win32';
  const powershell = windows && join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const shell = windows ? powershell : '/bin/sh';
  const hookCommand = hooks.beforeSubmitPrompt[0].command;
  const input = JSON.stringify({ hook_event_name: 'beforeSubmitPrompt', conversation_id: 'cursor-one', generation_id: 'turn-one', prompt: 'fixture private prompt' });
  const shellArgs = windows ? ['-NoProfile', '-NonInteractive', '-Command', hookCommand] : ['-c', hookCommand];
  const response = run(shell, shellArgs, env, input);
  assert.equal(response.status, 0, response.stderr);
  assert.equal(response.stdout, '');
  if (windows && process.env.ProgramFiles) {
    const gitBash = join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe');
    if (existsSync(gitBash)) {
      const result = run(gitBash, ['-c', hookCommand], env, input);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
    }
  }

  const parent = { conversation_id: 'cursor-one', generation_id: 'turn-one', user_email: 'fixture@private.example' };
  hook(launcher, env, 'sessionStart', { session_id: 'cursor-one' });
  assert.equal(jsonCommand(env, 'sessions')[0].status, 'active');
  assert.deepEqual(JSON.parse(hook(launcher, env, 'subagentStart', { ...parent, subagent_id: 'worker-one', task: 'fixture private assignment' })), { permission: 'allow' });
  assert.equal(hook(launcher, env, 'subagentStop', { ...parent, subagent_id: 'worker-one', status: 'completed' }), '{}');
  hook(launcher, env, 'postToolUseFailure', { ...parent, tool_use_id: 'failure-a', error_message: 'fixture private failure' });
  hook(launcher, env, 'postToolUseFailure', { ...parent, tool_use_id: 'failure-a' });
  hook(launcher, env, 'postToolUseFailure', { ...parent, tool_use_id: 'failure-b' });
  hook(launcher, env, 'postToolUseFailure', { ...parent, tool_use_id: 'interrupted', is_interrupt: true });
  assert.equal(hook(launcher, env, 'stop', { ...parent, status: 'error' }), '{}');
  hook(launcher, env, 'stop', { ...parent, status: 'error' });
  hook(launcher, env, 'stop', { ...parent, conversation_id: 'cursor-two', status: 'completed' });
  hook(launcher, env, 'stop', { ...parent, conversation_id: 'cursor-three', status: 'aborted', user_email: '@private.example' });
  const anonymous = { ...parent, status: 'completed', agent_transcript_path: '/fixture/private/transcript.jsonl' };
  hook(launcher, env, 'subagentStop', anonymous);
  hook(launcher, env, 'subagentStop', anonymous);

  const rows = jsonCommand(env, 'sessions');
  assert.equal(rows.find(row => row.sessionId === 'cursor-one').status, 'failed');
  assert.equal(rows.find(row => row.sessionId === 'cursor-one').accountLabel, 'f…@…');
  assert.equal(rows.find(row => row.sessionId === 'cursor-three').status, 'interrupted');
  assert.equal(rows.find(row => row.sessionId === 'cursor-three').accountLabel, undefined);
  assert.equal(rows.find(row => row.sessionId === 'worker-one').parentSessionId, 'cursor-one');
  assert.equal(rows.filter(row => row.sessionId.startsWith('subagent:')).length, 1);
  const alerts = jsonCommand(env, 'alerts').history;
  assert.equal(alerts.length, 6);
  assert.equal(alerts.filter(record => record.event.kind === 'tool.failed').length, 2);
  assert.ok(alerts.every(record => record.event.provider === 'cursor'));
  assert.doesNotMatch(JSON.stringify(rows), /private\.example/);
  assert.doesNotMatch(JSON.stringify([jsonCommand(env, 'events'), alerts]), /accountLabel|private\.example|fixture private|private\/transcript/);
  hook(launcher, env, 'sessionEnd', { conversation_id: 'cursor-one', user_email: null });
  assert.equal(jsonCommand(env, 'sessions').find(row => row.sessionId === 'cursor-one').accountLabel, 'f…@…');

  assert.equal(hook(launcher, env, 'beforeSubmitPrompt', '{malformed'), '');
  await writeFile(join(env.AGENTDECK_HOME, 'runtime', 'current.json'), 'broken fixture');
  assert.equal(hook(launcher, env, 'beforeSubmitPrompt', '{malformed'), '');
  assert.equal(hook(launcher, env, 'subagentStart', '{malformed'), '{"permission":"allow"}');
  assert.equal(hook(launcher, env, 'stop', '{malformed'), '{}');
});
