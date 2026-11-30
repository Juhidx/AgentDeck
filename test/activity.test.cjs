const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { setTimeout } = require('node:timers/promises');
const { sessionRows } = require('../dist/shared/sessions');
const { readAlerts } = require('../dist/runtime/alerts/store');
const { ActivityPanel } = require('../dist/extension/activity');

const cli = resolve(__dirname, '../dist/runtime/cli.js');

async function tempHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'AgentDeck activity '));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, env: { ...process.env, AGENTDECK_HOME: home } };
}

function runCli(env, ...args) {
  const child = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 8000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

function hook(program, env, provider, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [program, 'hook', provider, input.hook_event_name], {
      env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 8000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.stdin.once('error', reject);
    child.once('close', (code, signal) => {
      if (code !== 0) reject(new Error(`Hook process exited with ${code ?? signal}: ${stderr}`));
      else resolve({ stdout, stderr });
    });
    child.stdin.end(JSON.stringify(input));
  });
}

async function eventually(probe) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const result = await probe();
    if (result) return result;
    await setTimeout(50);
  }
  assert.fail('Expected activity did not arrive');
}

test('live projection separates providers and keeps late events from reopening a turn', () => {
  const event = (second, kind, fields) => ({
    provider: 'codex', sessionId: 'parent', kind, sourceEvent: 'PostToolUse',
    occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(), ...fields,
  });
  const rows = sessionRows([
    event(1, 'session.started', { sourceEvent: 'SessionStart' }),
    event(2, 'agent.active', { sourceEvent: 'UserPromptSubmit', turnId: 'prior' }),
    event(3, 'agent.active', { sourceEvent: 'UserPromptSubmit', turnId: 'current' }),
    event(4, 'agent.finished', { sourceEvent: 'Stop', turnId: 'prior' }),
    event(5, 'agent.finished', { sourceEvent: 'Stop', turnId: 'current' }),
    event(6, 'agent.active', { turnId: 'current' }),
    event(7, 'session.started', { sessionId: 'child', parentSessionId: 'parent', sourceEvent: 'SubagentStart' }),
    event(8, 'agent.needsInput', { provider: 'claude', sourceEvent: 'PermissionRequest' }),
  ].reverse());
  assert.deepEqual(rows.map(row => [row.provider, row.sessionId, row.status]), [
    ['claude', 'parent', 'waiting'], ['codex', 'child', 'active'], ['codex', 'parent', 'finished'],
  ]);
  assert.equal(rows[1].parentSessionId, 'parent');
  assert.equal(rows[2].previous.sourceEvent, 'UserPromptSubmit');
});

test('hook alerts coalesce overlapping Claude signals while separate sessions and tools stay independent', async t => {
  const { env } = await tempHome(t);
  const permission = { hook_event_name: 'PermissionRequest', session_id: 'claude-a', tool_use_id: 'tool-a' };
  await hook(cli, env, 'claude', permission);
  await hook(cli, env, 'claude', { hook_event_name: 'Notification', session_id: 'claude-a', notification_type: 'permission_prompt' });
  await hook(cli, env, 'claude', { ...permission, tool_use_id: 'tool-b' });
  await hook(cli, env, 'claude', { ...permission, session_id: 'claude-b' });
  await hook(cli, env, 'claude', { hook_event_name: 'Notification', session_id: 'claude-b', notification_type: 'idle_prompt' });
  const snapshot = runCli(env, 'alerts');
  assert.equal(snapshot.settings.desktopEnabled, false);
  assert.equal(snapshot.history.length, 4);
  assert.ok(snapshot.history.every(record => record.delivery === 'disabled'));
  assert.equal(snapshot.history[0].event.kind, 'agent.idle');
  assert.equal(snapshot.history.filter(record => record.event.sessionId === 'claude-a').length, 2);
  assert.equal(runCli(env, 'sessions').length, 2);
});

test('launcher applies alert policy and starts exactly one detached delivery without VS Code', async t => {
  const { home, env } = await tempHome(t);
  runCli(env, 'runtime', 'install');
  const launcher = join(home, 'launcher.cjs');
  const preload = join(home, 'desktop-fixture.cjs');
  const output = join(home, 'desktop-calls.jsonl');
  await writeFile(preload, `
    const child = require('node:child_process');
    const { appendFileSync } = require('node:fs');
    child.execFile = (executable, args, options, callback) => {
      appendFileSync(process.env.AGENTDECK_TEST_TOAST_LOG, JSON.stringify({ executable, args }) + '\\n');
      queueMicrotask(() => callback(null, '', ''));
    };
  `);
  const hookEnv = { ...env, NODE_OPTIONS: `--require "${preload.replaceAll('\\', '/')}"`, AGENTDECK_TEST_TOAST_LOG: output };
  const finish = { hook_event_name: 'Stop', session_id: 'hook-session', turn_id: 'short-turn', last_assistant_message: 'fixture private output' };
  runCli(env, 'alerts', 'settings', 'desktopEnabled=true', 'minimumDurationSeconds=3600');
  await hook(launcher, hookEnv, 'codex', { ...finish, hook_event_name: 'UserPromptSubmit' });
  assert.equal((await hook(launcher, hookEnv, 'codex', finish)).stdout.trim(), '{}');
  assert.equal((await readAlerts(home)).history[0].delivery, 'short-turn');

  runCli(env, 'alerts', 'settings', 'muted=true');
  await hook(launcher, hookEnv, 'codex', { ...finish, turn_id: 'muted-turn' });
  assert.equal((await readAlerts(home)).history[0].delivery, 'muted');
  runCli(env, 'alerts', 'settings', 'muted=false', 'minimumDurationSeconds=0', 'sound=true');

  const inputs = [
    { ...finish, turn_id: 'notify-turn' }, { ...finish, turn_id: 'notify-turn' },
    { ...finish, turn_id: 'notify-turn', session_id: 'different-session' },
  ];
  const replies = await Promise.all(inputs.map(input => hook(launcher, hookEnv, 'codex', input)));
  assert.ok(replies.every(reply => reply.stdout.trim() === '{}' && reply.stderr === ''));
  const records = await eventually(async () => {
    const sent = (await readAlerts(home)).history.filter(item => item.delivery === 'sent');
    return sent.length === 2 ? sent : undefined;
  });
  assert.deepEqual(records.map(record => record.event.sessionId).sort(), ['different-session', 'hook-session']);
  const calls = (await readFile(output, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify(await readAlerts(home)), /fixture private output/);
  assert.match(calls[0].executable, /powershell\.exe$|osascript$|notify-send$/);
});

test('dashboard activity refreshes on new events and persists only changed alert settings', async t => {
  const { home, env } = await tempHome(t);
  const previous = process.env.AGENTDECK_HOME;
  process.env.AGENTDECK_HOME = home;
  const messages = [];
  const panel = new ActivityPanel(message => messages.push(message));
  t.after(() => {
    panel.setVisible(false);
    if (previous === undefined) delete process.env.AGENTDECK_HOME;
    else process.env.AGENTDECK_HOME = previous;
  });
  panel.setVisible(true);
  panel.selectTab('alerts');
  await eventually(() => messages.find(message => message.type === 'alerts'));
  await panel.saveSettings({ muted: true });
  assert.equal((await readAlerts(home)).settings.muted, true);
  assert.ok(messages.some(message => message.type === 'alert-settings-saved'));
  await hook(cli, env, 'codex', { hook_event_name: 'UserPromptSubmit', session_id: 'seen-live', turn_id: 'active-turn' });
  const activity = await eventually(() => messages.find(message => message.type === 'live' && message.rows.length > 0));
  assert.equal(activity.rows[0].sessionId, 'seen-live');
  assert.equal(activity.rows[0].status, 'active');
});
