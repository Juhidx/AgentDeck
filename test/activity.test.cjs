const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { mkdir, readFile, readdir, rm, stat, symlink, utimes, writeFile } = require('node:fs/promises');

const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { dismissibleAt, sessionRows } = require('../dist/shared/sessions');
const { liveWorkerTree } = require('../dist/shared/live-tree');
const { readAlerts, updateAlertSettings } = require('../dist/runtime/alerts/store');
const { claimAlert, routeAgentEvent } = require('../dist/runtime/alerts/router');
const { EditorFocusLease, hasFocusedEditor } = require('../dist/runtime/focus');
const { ActivityPanel } = require('../dist/extension/activity');
const { eventChangePath, recentEvents, SessionEventFallback, storeEvent } = require('../dist/runtime/event-store');
const { pruneStoredSessions, readStoredSessions } = require('../dist/runtime/session-store');
const { createTempHomes, eventually, preloadLauncher, withEnvOverrides } = require('./helpers/fixture.cjs');

const cli = resolve(__dirname, '../dist/runtime/cli.js');

async function tempHome(t) {
  const { root: home, env } = await createTempHomes(t, 'AgentDeck activity ');
  return { home, env: { ...env, AGENTDECK_HOME: home } };
}

test('Live reuses its fallback scan while keeping legacy and interrupted raw events visible', async t => {
  const { home } = await tempHome(t);
  const { readSessions } = require('../dist/runtime/live');
  const events = join(home, 'events');
  const occurredAt = new Date().toISOString();
  const event = { provider: 'claude', sourceEvent: 'Stop', kind: 'agent.finished', occurredAt };
  await storeEvent({ ...event, sessionId: 'projected', projectLabel: 'Preserved project' }, home);
  await writeFile(join(events, `${randomUUID()}.json`), JSON.stringify({ ...event, sessionId: 'legacy' }));
  const pending = join(events, `${randomUUID()}.json`);
  await writeFile(pending, '{');

  const files = require('node:fs/promises');
  const rawReads = [];
  t.mock.method(files, 'readFile', (path, ...args) => {
    if (typeof path === 'string' && path.startsWith(events) && path.endsWith('.json')) rawReads.push(path);
    return readFile(path, ...args);
  });
  const fallback = new SessionEventFallback(home);
  const read = () => readSessions(home, [], fallback);
  const before = await read();
  assert.deepEqual(before.map(row => row.sessionId).sort(), ['legacy', 'projected']);
  assert.equal(before.find(row => row.sessionId === 'projected').projectLabel, 'Preserved project');
  assert.equal(rawReads.length, 3);
  rawReads.length = 0;
  await writeFile(pending, JSON.stringify({ ...event, sessionId: 'interrupted' }));
  assert.deepEqual((await read()).map(row => row.sessionId).sort(), ['interrupted', 'legacy', 'projected']);
  assert.deepEqual(rawReads, [pending]);
});

test('session retention caps recent projections and removes old files', async t => {
  const { home } = await tempHome(t);
  const directory = join(home, 'sessions');
  await mkdir(directory);
  const now = new Date();
  const stale = new Date(now.getTime() - 8 * 24 * 60 * 60_000);
  const filenames = Array.from({ length: 1002 }, (_, index) => index.toString(16).padStart(64, '0') + '.json');
  for (let index = 0; index < filenames.length; index += 32) {
    await Promise.all(filenames.slice(index, index + 32).map(async (filename, offset) => {
      const path = join(directory, filename);
      await writeFile(path, JSON.stringify([{ provider: 'claude', sourceEvent: 'Stop', kind: 'agent.finished',
        occurredAt: now.toISOString(), sessionId: `session-${index + offset}` }]));
      if (index + offset <= 1) {
        const time = index + offset === 0 ? stale : new Date(now.getTime() - 60_000);
        await utimes(path, time, time);
      }
    }));
  }
  const { events } = await readStoredSessions(home);
  assert.equal(events.length, 1000);
  assert.ok(events.every(event => event.sessionId !== 'session-0' && event.sessionId !== 'session-1'));
  await pruneStoredSessions(home, now.getTime() - 7 * 24 * 60 * 60_000);
  assert.equal((await readdir(directory)).length, 1000);
  await assert.rejects(stat(join(directory, filenames[0])), { code: 'ENOENT' });
  await assert.rejects(stat(join(directory, filenames[1])), { code: 'ENOENT' });
});

function runCli(env, ...args) {
  const child = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 8000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test('alerts quarantine unreadable JSON and preserve future settings during edits', async t => {
  const { home } = await tempHome(t);
  const path = join(home, 'alerts.json');
  await writeFile(path, '{"history":');
  const recovered = await Promise.all([readAlerts(home), readAlerts(home)]);
  assert.deepEqual(recovered[0], recovered[1]);
  assert.deepEqual(recovered[0].history, []);
  assert.equal(recovered[0].settings.desktopEnabled, false);
  const copies = (await readdir(home)).filter(name => name.startsWith('alerts.json.corrupt-'));
  assert.equal(copies.length, 1);
  assert.equal(await readFile(join(home, copies[0]), 'utf8'), '{"history":');

  const alert = {
    id: 'fixture', category: 'completion', delivery: 'sent',
    event: { provider: 'codex', kind: 'agent.finished', sessionId: 'session', sourceEvent: 'Stop',
      occurredAt: new Date().toISOString(), prompt: 'fixture prompt' },
  };
  await writeFile(path, JSON.stringify({
    history: [alert, { ...alert, id: 'bad-delivery', delivery: 'unknown' }, { ...alert, id: '/invalid' }],
    settings: { desktopEnabled: true, relayJob: false },
  }));
  const { settings, history } = await readAlerts(home);
  assert.deepEqual(history.map(entry => entry.id), ['fixture']);
  assert.equal(Object.hasOwn(history[0].event, 'prompt'), false);
  assert.equal(settings.desktopEnabled, true);
  assert.equal(settings.quotaReset, true);
  assert.equal(Object.hasOwn(settings, 'relayJob'), false);
  await assert.rejects(updateAlertSettings({ relayJob: true }, home), /Unknown alert setting/);
  await updateAlertSettings({ muted: true }, home);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).settings.relayJob, false);
});

function activityPanel(t, env, ...args) {
  const keys = ['AGENTDECK_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ANTIGRAVITY_HOME', 'FLEET_DIR'];
  withEnvOverrides(t, Object.fromEntries(keys.map(key => [key, env[key]])));
  const panel = new ActivityPanel(...args);
  t.after(() => panel.dispose());
  return panel;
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

function manualClock() {
  let time = Date.now();
  let timer;
  return {
    now: () => time,
    set(callback) { return timer = callback; },
    clear(callback) { if (callback === timer) timer = undefined; },
    scheduled: () => timer !== undefined,
    async advance(ms) {
      await eventually(() => timer);
      time += ms;
      const callback = timer;
      timer = undefined;
      callback();
      await eventually(() => timer);
    },
  };
}

test('activity replies after hiding, reruns a busy poll, and releases its timers on disposal', async t => {
  const { home, env } = await tempHome(t);
  const messages = [];
  const clock = manualClock();
  let enter;
  let release;
  const started = new Promise(resolve => { enter = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const panel = activityPanel(t, env, message => messages.push(message), undefined, {
    async read() { enter(); await blocked; return []; },
  }, clock);
  panel.selectTab('live');
  panel.setVisible(true);
  await started;
  panel.selectTab('alerts');
  release();
  // The original Live read is stale once the tab changes. A queued poll must
  // send a fresh snapshot without waiting for the manual clock to advance.
  await eventually(() => messages.find(message => message.type === 'live:update'));
  await eventually(() => clock.scheduled());
  const saved = panel.saveSettings({ muted: true });
  panel.setVisible(false);
  await saved;
  await panel.saveSettings({ muted: 'invalid' });
  assert.ok(messages.some(message => message.type === 'alerts:settingsSaved' && message.settings.muted));
  assert.ok(messages.some(message => message.type === 'ui:feedback' && message.scope === 'alerts:settings'));
  assert.equal((await readAlerts(home)).settings.muted, true);
  panel.setVisible(true);
  await eventually(() => clock.scheduled());
  panel.dispose();
  assert.equal(clock.scheduled(), false);
  assert.equal(await panel.readTitles([{ provider: 'codex', sessionId: 'session' }]), undefined);
  panel.setVisible(true);
  assert.equal(clock.scheduled(), false);
});

test('Live worker tree caps nesting and represents peers, detached workers and cyclic lineage once', () => {
  const rows = [
    { provider: 'codex', sessionId: 'driver' },
    { provider: 'antigravity', sessionId: 'first', parentProvider: 'codex', parentSessionId: 'driver' },
    { provider: 'claude', sessionId: 'second', parentProvider: 'antigravity', parentSessionId: 'first' },
    { provider: 'kimi', sessionId: 'third', parentProvider: 'claude', parentSessionId: 'second' },
    { provider: 'kimi', sessionId: 'fourth', parentSessionId: 'third' },
    { provider: 'copilot', sessionId: 'peer', projectLabel: 'Shared workspace' },
    { provider: 'cursor', sessionId: 'detached', parentProvider: 'codex', parentSessionId: 'driver', detachedFromParent: true },
    { provider: 'claude', sessionId: 'a', parentSessionId: 'b' },
    { provider: 'claude', sessionId: 'b', parentSessionId: 'a' },
    { provider: 'codex', sessionId: 'self', parentSessionId: 'self' },
  ];
  const tree = liveWorkerTree(rows);
  assert.deepEqual(tree.map(node => node.key), ['codex:driver', 'copilot:peer', 'cursor:detached', 'codex:self', 'claude:a']);
  const driver = tree[0];
  assert.deepEqual(driver.children.map(node => node.key), ['antigravity:first']);
  assert.deepEqual(driver.children[0].children.map(({ key, viaProvider, children }) => [key, viaProvider, children.length]), [
    ['claude:second', undefined, 0], ['kimi:third', 'claude', 0], ['kimi:fourth', 'kimi', 0],
  ]);
  assert.deepEqual(tree.at(-1), { key: 'claude:a', children: [{ key: 'claude:b', children: [] }] });
});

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
    Object.defineProperty(process, 'execPath', { value: 'Code.exe' });
    child.execFile = (executable, args, options, callback) => {
      appendFileSync(process.env.AGENTDECK_TEST_TOAST_LOG, JSON.stringify({ executable, args }) + '\\n');
      queueMicrotask(() => callback(null, '', ''));
    };
  `);
  await preloadLauncher(home, preload);
  const hookEnv = { ...env, AGENTDECK_TEST_TOAST_LOG: output };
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
  const messages = [];
  const panel = activityPanel(t, env, message => messages.push(message));
  panel.setVisible(true);
  panel.selectTab('alerts');
  await eventually(() => messages.find(message => message.type === 'alerts:update'));
  await panel.saveSettings({ muted: true });
  assert.equal((await readAlerts(home)).settings.muted, true);
  assert.ok(messages.some(message => message.type === 'alerts:settingsSaved'));
  await hook(cli, env, 'codex', { hook_event_name: 'UserPromptSubmit', session_id: 'seen-live', turn_id: 'active-turn' });
  const activity = await eventually(() => messages.find(message => message.type === 'live:update' && message.rows.length > 0));
  assert.equal(activity.rows[0].sessionId, 'seen-live');
  assert.equal(activity.rows[0].status, 'active');
  const firstToken = await readFile(eventChangePath(home), 'utf8');
  await hook(cli, env, 'codex', { hook_event_name: 'Stop', session_id: 'seen-live', turn_id: 'active-turn' });
  await eventually(() => messages.find(message => message.type === 'live:update' && message.rows[0]?.status === 'finished'));
  const secondToken = await readFile(eventChangePath(home), 'utf8');
  assert.match(secondToken, /^\d+-[a-f0-9-]{36}$/);
  assert.notEqual(secondToken, firstToken);
});

test('Live dismisses a completed row until a new turn and preserves the hook timeline', async t => {
  const { home, env } = await tempHome(t);
  const messages = [];
  const panel = activityPanel(t, env, message => messages.push(message), () => [env.ANTIGRAVITY_HOME], { read: async () => [] });
  const { readSessionEvents } = require('../dist/runtime/session-store');
  const base = { provider: 'codex', sessionId: 'dismissed-chat' };
  const start = Date.now() - 10_000;
  const send = (offset, kind, sourceEvent, turnId) => storeEvent({
    ...base, kind, sourceEvent, turnId, occurredAt: new Date(start + offset).toISOString(),
  }, home);
  await send(0, 'agent.active', 'UserPromptSubmit', 'first-turn');
  for (let index = 1; index <= 6; index++) {
    await storeEvent({ ...base, kind: 'agent.active', sourceEvent: 'PostToolUse', turnId: 'first-turn',
      toolCallId: `tool-${index}`, occurredAt: new Date(start + index).toISOString() }, home);
  }
  await send(1000, 'agent.finished', 'Stop', 'first-turn');

  panel.selectTab('live');
  panel.setVisible(true);
  const latest = () => messages.findLast(message => message.type === 'live:update');
  const row = (await eventually(() => latest()?.rows[0]));
  assert.equal(row.status, 'finished');
  assert.equal(row.trail.length, 5);
  const request = { ...base, lastOccurredAt: row.last.occurredAt };
  await panel.dismissRow({ ...request, lastOccurredAt: 'stale-row' });
  assert.equal(runCli(env, 'sessions').length, 1);
  const originalEvents = await readSessionEvents(base, home);
  await panel.dismissRow(request);
  await eventually(() => latest()?.rows.length === 0);
  assert.deepEqual(await readSessionEvents(base, home), originalEvents);

  await send(2000, 'agent.finished', 'Stop');
  assert.deepEqual(runCli(env, 'sessions'), []);
  await send(3000, 'agent.active', 'UserPromptSubmit', 'second-turn');
  const reopened = await eventually(() => latest()?.rows.find(row => row.status === 'active'));
  assert.equal(reopened.sessionId, base.sessionId);
  await panel.dismissRow(request);
  assert.equal(runCli(env, 'sessions').length, 1);
});

test('Fleet snapshots stay read-only and refresh Live without an AgentDeck hook event', async t => {
  const { home, env } = await tempHome(t);
  const messages = [];
  const clock = manualClock();
  const panel = activityPanel(t, env, message => messages.push(message), undefined, undefined, clock);
  const jobs = join(env.FLEET_DIR, 'jobs');
  await mkdir(jobs, { recursive: true });
  const path = join(jobs, 'build.json');
  const started = Math.floor(Date.now() / 1000) - 30;
  const build = { id: 'build', agent: 'shell', state: 'running', started, beat: started + 20,
    step: 2, total: 4, title: 'private prompt', note: 'private command', cwd: 'C:\\private\\Dashboard' };
  const bytes = JSON.stringify(build);
  await Promise.all([
    writeFile(path, bytes),
    writeFile(join(jobs, 'relay.json'), JSON.stringify({ ...build, id: 'relay', agent: 'AGY', state: 'failed',
      cwd: 'https://example.test/Private' })),
    writeFile(join(jobs, 'retired.json'), JSON.stringify({ ...build, id: 'retired', state: 'done', started: 100, beat: 101 })),
    writeFile(join(jobs, 'broken.json'), '{'),
    writeFile(join(jobs, 'wrong-id.json'), bytes),
  ]);
  const rows = runCli(env, 'sessions');
  assert.deepEqual(rows.map(row => [row.sessionId, row.provider, row.source, row.status]), [
    ['fleet:build', 'shell', 'shell', 'active'], ['fleet:relay', 'antigravity', 'fleet', 'failed'],
  ]);
  assert.equal(rows[0].projectLabel, 'Dashboard');
  assert.equal(rows[1].projectLabel, undefined);
  assert.deepEqual(rows[0].progress, { step: 2, total: 4 });
  assert.equal(rows[0].heartbeatAt, new Date(build.beat * 1000).toISOString());
  const day = 24 * 60 * 60 * 1000;
  assert.equal(dismissibleAt({ ...rows[0], last: { ...rows[0].last, occurredAt: new Date(Date.now() - 2 * day).toISOString() } }),
    Date.parse(rows[0].heartbeatAt) + day);
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.equal(await readFile(path, 'utf8'), bytes);
  panel.selectTab('live');
  panel.setVisible(true);
  await eventually(() => messages.find(message => message.type === 'live:update' && message.rows[0]?.status === 'active'));
  const tokenPath = eventChangePath(home);
  await assert.rejects(stat(tokenPath), { code: 'ENOENT' });
  const finished = JSON.stringify({ ...build, state: 'done', step: 4, beat: started + 21 });
  panel.selectTab('alerts');
  await writeFile(path, finished);
  await clock.advance(10_000);
  await eventually(() => messages.find(message => message.type === 'live:update' && message.rows[0]?.status === 'finished'));
  await assert.rejects(stat(tokenPath), { code: 'ENOENT' });
  assert.equal(await readFile(path, 'utf8'), finished);
  panel.selectTab('live');
  const completed = messages.findLast(message => message.type === 'live:update').rows[0];
  await panel.dismissRow({ provider: completed.provider, sessionId: completed.sessionId,
    lastOccurredAt: completed.last.occurredAt });
  assert.ok(!runCli(env, 'sessions').some(row => row.sessionId === 'fleet:build'));
  assert.equal(await readFile(path, 'utf8'), finished);
  await writeFile(path, JSON.stringify({ ...build, started: started + 22, beat: started + 23 }));
  await clock.advance(3000);
  await eventually(() => messages.findLast(message => message.type === 'live:update').rows
    .some(row => row.sessionId === 'fleet:build' && row.status === 'active'));
});

test('Live follows durable Fleet pointers to in-workspace job metadata and ignores unsafe pointers', async t => {
  const { home, env } = await tempHome(t);
  const jobs = join(env.FLEET_DIR, 'jobs');
  const project = join(home, 'Fixture workspace');
  const store = join(project, '.worker-state', 'durable-jobs');
  const id = 'a'.repeat(16);
  const run = join(store, 'runs', id);
  const outside = join(home, 'outside');
  const created = Date.now() - 15_000;
  const heartbeat = created + 500;
  const record = { id, agent: 'codex', status: 'running', created_at: created, runner: { heartbeat_at: heartbeat },
    extra: 'private prompt', working_directory: project };
  await Promise.all([jobs, run, outside, join(store, 'jobs')].map(path => mkdir(path, { recursive: true })));
  const pointer = fields => JSON.stringify({ jobId: id, workdir: project, durableRunDir: run, ...fields });
  const pointerPath = join(jobs, `${id}.json`);
  const legacyMeta = join(store, 'jobs', `${id}.json`);
  await writeFile(pointerPath, pointer());
  await writeFile(legacyMeta, JSON.stringify(record));
  await writeFile(join(run, 'meta.json'), JSON.stringify({ ...record, status: 'queued' }));

  const externalId = 'b'.repeat(16);
  const linkedId = 'c'.repeat(16);
  const brokenId = 'd'.repeat(16);
  const oldId = 'e'.repeat(16);
  const oldRun = join(store, 'runs', oldId);
  await mkdir(oldRun);
  await symlink(outside, join(store, 'runs', linkedId), process.platform === 'win32' ? 'junction' : 'dir');
  await Promise.all([
    writeFile(join(jobs, `${externalId}.json`), pointer({ jobId: externalId, durableRunDir: outside })),
    writeFile(join(jobs, `${linkedId}.json`), pointer({ jobId: linkedId, durableRunDir: join(store, 'runs', linkedId) })),
    writeFile(join(jobs, `${brokenId}.json`), pointer({ jobId: brokenId, durableRunDir: join(store, 'runs', brokenId) })),
    writeFile(join(jobs, `${oldId}.json`), pointer({ jobId: oldId, durableRunDir: oldRun })),
    writeFile(join(outside, 'meta.json'), JSON.stringify({ ...record, id: linkedId })),
    writeFile(join(oldRun, 'meta.json'), JSON.stringify({ ...record, id: oldId, status: 'completed', created_at: 1000, finished_at: 2000 })),
  ]);
  const rows = runCli(env, 'sessions');
  assert.deepEqual(rows.map(row => [row.sessionId, row.status]), [[`fleet:${id}`, 'active']]);
  assert.equal(rows[0].projectLabel, 'Fixture workspace');
  assert.equal(rows[0].last.occurredAt, new Date(heartbeat).toISOString());
  assert.doesNotMatch(JSON.stringify(rows), /private|\.worker-state/);

  const finished = created + 1000;
  const finalBytes = JSON.stringify({ ...record, status: 'completed', finished_at: finished });
  const { FleetJobReader } = require('../dist/runtime/sources/fleet');
  const reader = new FleetJobReader(env.FLEET_DIR);
  assert.deepEqual(await reader.read(), rows);
  await rm(legacyMeta);
  await writeFile(join(run, 'meta.json'), finalBytes);
  const completed = await reader.read();
  assert.deepEqual(completed.map(row => [row.sessionId, row.status]), [[`fleet:${id}`, 'finished']]);
  assert.equal(completed[0].last.occurredAt, new Date(finished).toISOString());
  assert.equal(await readFile(pointerPath, 'utf8'), pointer());
  assert.equal(await readFile(join(run, 'meta.json'), 'utf8'), finalBytes);
});

test('Live merges verified Relay jobs with hook sessions and detaches ongoing workers from a dismissed parent', async t => {
  const { home, env } = await tempHome(t);
  const { dismissSession } = require('../dist/runtime/live');
  const jobs = join(env.FLEET_DIR, 'jobs');
  const project = join(home, 'Relay fixture');
  const workerId = 'c'.repeat(16);
  const chainedId = 'd'.repeat(16);
  const created = Date.now() - 15_000;
  await mkdir(jobs, { recursive: true });

  async function publish(id, agent, lineage) {
    const durableRunDir = join(project, '.worker-state', 'durable-jobs', 'runs', id);
    await mkdir(durableRunDir, { recursive: true });
    const metadata = { id, agent, created_at: created, runner: { heartbeat_at: created + 1000 }, step: 2, total: 4 };
    const metadataPath = join(durableRunDir, 'meta.json');
    await writeFile(metadataPath, JSON.stringify({ ...metadata, status: 'running' }));
    await writeFile(join(jobs, `${id}.json`), JSON.stringify({ jobId: id, workdir: project, durableRunDir, ...lineage }));
    return () => writeFile(metadataPath, JSON.stringify({ ...metadata, status: 'completed', finished_at: Date.now() }));
  }

  const parent = { parentProvider: 'claude', parentSessionId: 'driver' };
  const finishWorker = await publish(workerId, 'agy', parent);
  await publish(chainedId, 'kimi', { ...parent, parentJobId: workerId });
  const driver = { session_id: 'driver' };
  await hook(cli, env, 'claude', { ...driver, hook_event_name: 'UserPromptSubmit' });
  const worker = { conversationId: 'agy-worker', hookEventName: 'Stop', fullyIdle: true };
  const workerHook = spawnSync(process.execPath, [cli, 'hook', 'antigravity', 'Stop'], {
    env: { ...env, AGENTDECK_RELAY_JOB_ID: workerId }, encoding: 'utf8', input: JSON.stringify(worker), timeout: 8000,
  });
  assert.ifError(workerHook.error);
  assert.equal(workerHook.status, 0, workerHook.stderr);
  await hook(cli, { ...env, AGENTDECK_RELAY_JOB_ID: workerId }, 'codex', {
    hook_event_name: 'UserPromptSubmit', session_id: 'independent-codex', cwd: project,
  });

  const sessions = () => runCli(env, 'sessions');
  const get = (rows, id) => rows.find(row => row.sessionId === id);
  const live = sessions();
  assert.equal(live.length, 4);
  const merged = get(live, 'agy-worker');
  assert.equal(merged.relayJobId, workerId);
  assert.equal(merged.parentProvider, 'claude');
  assert.equal(merged.parentSessionId, 'driver');
  assert.equal(merged.status, 'active');
  assert.equal(merged.last.sourceEvent, 'Stop');
  assert.deepEqual(merged.progress, { step: 2, total: 4 });
  assert.equal(get(live, `fleet:${chainedId}`).parentSessionId, 'agy-worker');
  assert.equal(get(live, `fleet:${chainedId}`).parentProvider, 'antigravity');
  assert.equal(get(live, 'independent-codex').parentSessionId, undefined);
  assert.equal(get(live, 'independent-codex').relayJobId, undefined);
  assert.doesNotMatch(JSON.stringify(await readAlerts(home)), /relayJobId/);

  await hook(cli, env, 'claude', { ...driver, hook_event_name: 'Stop' });
  await dismissSession(get(sessions(), 'driver'), home);
  const detached = sessions();
  assert.equal(get(detached, 'driver'), undefined);
  assert.equal(get(detached, 'agy-worker').detachedFromParent, true);
  assert.equal(get(detached, `fleet:${chainedId}`).detachedFromParent, undefined);

  await finishWorker();
  const complete = get(sessions(), 'agy-worker');
  assert.equal(complete.status, 'finished');
  assert.equal(complete.last.sourceEvent, 'FleetDone');
  assert.equal(get(sessions(), `fleet:${chainedId}`).detachedFromParent, true);
  await dismissSession(complete, home);
  const survivor = get(sessions(), `fleet:${chainedId}`);
  assert.equal(survivor.detachedFromParent, true);
  await rm(join(jobs, `${workerId}.json`));
  assert.equal(get(sessions(), 'agy-worker'), undefined);
  await storeEvent({ provider: 'antigravity', sessionId: 'agy-worker', sourceEvent: 'PreInvocation',
    kind: 'agent.active', startsTurn: true, occurredAt: new Date(Date.parse(complete.last.occurredAt) + 10_000).toISOString() }, home);
  assert.equal(get(sessions(), 'agy-worker').status, 'active');
});

test('Codex forks preserve child identity, recover verified parents and reconcile hook rows', async t => {
  const { home, env } = await tempHome(t);
  const at = Date.now();
  const time = offset => new Date(at + offset).toISOString();
  const directory = join(env.CODEX_HOME, 'sessions', '2026', '12', '02');
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'rollout-2026-12-02T10-00-00-child.jsonl');
  const fork = [
    { type: 'session_meta', ordinal: 0, timestamp: time(0), payload: { id: 'child', session_id: 'parent',
      source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } } } },
    { type: 'session_meta', ordinal: 1, timestamp: time(-1000), payload: { id: 'parent', source: 'vscode' } },
    { type: 'event_msg', ordinal: 2, timestamp: time(-500), payload: { type: 'task_complete', last_agent_message: 'private parent output' } },
    { type: 'event_msg', ordinal: 3, timestamp: time(1000), payload: { type: 'task_started' } },
  ];
  await writeFile(path, fork.map(record => JSON.stringify(record)).join('\n') + '\n');
  const writeRoot = (filenameId, headerId) => writeFile(join(directory, `rollout-2026-12-02T09-00-00-${filenameId}.jsonl`), [
    { type: 'session_meta', ordinal: 0, timestamp: time(-1000), payload: { id: headerId, source: 'vscode' } },
    { type: 'event_msg', timestamp: time(-500), payload: { type: 'task_started' } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  await writeRoot('peer', 'peer');
  await writeRoot('parent', 'wrong-id');
  assert.deepEqual(runCli(env, 'sessions').map(row => row.sessionId), ['child']);

  await writeRoot('parent', 'parent');
  const discovered = runCli(env, 'sessions');
  assert.deepEqual(discovered.map(row => [row.sessionId, row.parentSessionId, row.status]), [
    ['child', 'parent', 'active'], ['parent', undefined, 'active'],
  ]);
  assert.deepEqual(discovered.map(row => row.source), ['rollout', 'rollout']);

  const hook = { provider: 'codex', sessionId: 'parent', sourceEvent: 'UserPromptSubmit', kind: 'agent.active', occurredAt: time(0) };
  await storeEvent(hook, home);
  await storeEvent({ ...hook, sessionId: 'child', sourceEvent: 'SubagentStart', kind: 'session.started',
    parentSessionId: 'parent', occurredAt: time(1500) }, home);
  const running = runCli(env, 'sessions');
  assert.equal(running.length, 2);
  assert.equal(running[0].last.occurredAt, time(1500));
  assert.equal(running[1].last.sourceEvent, 'UserPromptSubmit');
  await writeFile(path, [...fork, { type: 'event_msg', ordinal: 4, timestamp: time(2000),
    payload: { type: 'turn_complete', last_agent_message: 'private child output' } }]
    .map(record => JSON.stringify(record)).join('\n') + '\n');
  const completed = runCli(env, 'sessions');
  assert.deepEqual(completed.map(row => [row.sessionId, row.parentSessionId, row.status]), [
    ['child', 'parent', 'finished'], ['parent', undefined, 'active'],
  ]);
  assert.doesNotMatch(JSON.stringify(completed), /private/);
});

test('Antigravity transcript subagents reconcile with hooks and existing Snitch feed rows', async t => {
  const { home, env } = await tempHome(t);
  const makeId = digit => `${digit.repeat(8)}-0000-0000-0000-000000000000`;
  const parent = makeId('a');
  const child = makeId('b');
  const unrelated = makeId('c');
  const standalone = makeId('d');
  const competingParents = [makeId('e'), makeId('f')];
  const now = Date.now() - 10_000;
  const time = offset => new Date(now + offset).toISOString();
  const userInput = (source, offset) => ({ type: 'USER_INPUT', created_at: time(offset), source, content: 'private fixture prompt' });
  async function writeTranscript(id, records) {
    const logs = join(env.ANTIGRAVITY_HOME, 'brain', id, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    await writeFile(join(logs, 'transcript.jsonl'), records.map(record => JSON.stringify(record)).join('\n') + '\n');
  }
  const jobs = join(env.FLEET_DIR, 'jobs');
  await mkdir(jobs, { recursive: true });
  const snitchId = 'agy-sub-00000000';
  const snitch = JSON.stringify({ id: snitchId, agent: 'agy', source: 'agy-subagent-events', session_id: child,
    started: Math.floor(now / 1000), beat: Math.floor((now + 10_000) / 1000), state: 'running' });
  await Promise.all([
    writeTranscript(parent, [
      userInput('USER_EXPLICIT', 0),
      { type: 'PLANNER_RESPONSE', created_at: time(1000), tool_calls: [{ name: 'swarm', args: { action: 'add' } }] },
      { type: 'GENERIC', created_at: time(1100), content: `Spawned ${child}` },
      { type: 'GENERIC', created_at: time(1300), content: unrelated },
    ]),
    writeTranscript(child, [
      userInput('SYSTEM_MESSAGE', 1200),
      { type: 'PLANNER_RESPONSE', created_at: time(3000), tool_calls: [], content: 'private fixture response' },
    ]),
    writeTranscript(unrelated, [userInput('USER_EXPLICIT', 1500)]),
    writeTranscript(standalone, [userInput('SYSTEM_MESSAGE', 1400)]),
    ...competingParents.map(id => writeTranscript(id, [
      userInput('USER_EXPLICIT', 0),
      { type: 'PLANNER_RESPONSE', created_at: time(1000), tool_calls: [{ name: 'invoke_subagent' }] },
      { type: 'GENERIC', created_at: time(1100), content: `Spawned ${standalone}` },
    ])),
    writeTranscript(makeId('9'), [
      userInput('USER_EXPLICIT', 0),
      { type: 'PLANNER_RESPONSE', created_at: time(1000), tool_calls: [{ name: 'invoke_subagent' }] },
      { type: 'GENERIC', created_at: time(1050), content: 'a'.repeat(1_200_000) },
      { type: 'GENERIC', created_at: time(1100), content: `Unrelated record with ${child}` },
    ]),
    writeFile(join(jobs, `${snitchId}.json`), snitch),
    writeFile(join(jobs, 'older-snitch.json'), JSON.stringify({ ...JSON.parse(snitch), id: 'older-snitch',
      state: 'failed', beat: Math.floor(now / 1000) })),
  ]);
  const { FleetJobReader } = require('../dist/runtime/sources/fleet');
  assert.deepEqual((await new FleetJobReader(env.FLEET_DIR).read()).map(row => [row.sessionId, row.status]), [[child, 'active']]);
  const common = { provider: 'antigravity', sourceEvent: 'PostToolUse', kind: 'agent.active' };
  await storeEvent({ ...common, sessionId: child, occurredAt: time(2000) }, home);
  await storeEvent({ ...common, sessionId: standalone, occurredAt: time(2200) }, home);
  const { SessionTitleReader } = require('../dist/runtime/session-titles');
  const titles = await new SessionTitleReader(true, () => [env.ANTIGRAVITY_HOME]).read(
    [parent, child, standalone].map(sessionId => ({ provider: 'antigravity', sessionId })),
  );
  assert.deepEqual([...titles], [[`antigravity:${parent}`, 'private fixture prompt']]);
  const fallback = runCli(env, 'sessions');
  assert.deepEqual(fallback.map(row => row.sessionId), [child, standalone, parent]);
  assert.equal(fallback[2].source, 'agyfeed');
  assert.equal(fallback[2].last.sourceEvent, 'PostInvocation');
  assert.equal(fallback[1].parentSessionId, undefined);
  const parentNode = liveWorkerTree(fallback).find(row => row.key === `antigravity:${parent}`);
  assert.deepEqual(parentNode.children.map(row => row.key), [`antigravity:${child}`]);
  await storeEvent({ ...common, sessionId: parent, occurredAt: time(1500) }, home);
  const result = runCli(env, 'sessions');
  assert.deepEqual(result.map(row => [row.sessionId, row.parentSessionId, row.status, row.isSubagent]), [
    [child, parent, 'finished', true], [standalone, undefined, 'active', true], [parent, undefined, 'active', undefined],
  ]);
  assert.equal(result[0].source, 'agyfeed');
  assert.equal(result[0].origin, 'swarm');
  assert.equal(result[1].origin, 'subagent');
  assert.equal(result[2].last.sourceEvent, 'PostToolUse');
  assert.doesNotMatch(JSON.stringify(result), /private fixture/);
  assert.equal(await readFile(join(jobs, `${snitchId}.json`), 'utf8'), snitch);
});

test('stores and alerts on separate subagent turns without a turn ID, while deduplicating lifecycle events', async t => {
  const { home } = await tempHome(t);
  const base = { provider: 'claude', sessionId: 'child', parentSessionId: 'parent' };
  const events = [
    { sourceEvent: 'SubagentStart', kind: 'session.started' },
    { sourceEvent: 'UserPromptSubmit', kind: 'agent.active' },
    { sourceEvent: 'Stop', kind: 'agent.finished' },
    { sourceEvent: 'UserPromptSubmit', kind: 'agent.active' },
    { sourceEvent: 'Stop', kind: 'agent.finished' },
    { sourceEvent: 'SubagentStop', kind: 'agent.finished', turnId: 'final-turn' },
    { sourceEvent: 'SubagentStop', kind: 'agent.finished' },
    { sourceEvent: 'SubagentStart', kind: 'session.started', turnId: 'opening-turn' },
  ];
  for (const [index, fields] of events.entries()) {
    const event = { ...base, ...fields, occurredAt: new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString() };
    await storeEvent(event, home);
    await routeAgentEvent(event, home);
  }
  const stored = await recentEvents(home);
  assert.deepEqual(stored.map(event => event.sourceEvent).reverse(), events.slice(0, 6).map(event => event.sourceEvent));
  const alerts = (await readAlerts(home)).history;
  assert.deepEqual(alerts.map(alert => alert.event.sourceEvent).reverse(), ['Stop', 'Stop', 'SubagentStop']);
});

test('focused editors suppress alerts only while the preference and a live heartbeat are present', async t => {
  const { home, env } = await tempHome(t);
  const firstEditor = new EditorFocusLease(home);
  const secondEditor = new EditorFocusLease(home);
  await Promise.all([firstEditor.renew(), secondEditor.renew()]);
  await writeFile(join(home, 'alerts.json'), JSON.stringify({ settings: { desktopEnabled: true }, history: [] }));
  assert.equal((await readAlerts(home)).settings.suppressWhenEditorFocused, false);
  const event = turnId => ({
    provider: 'codex', kind: 'agent.finished', sourceEvent: 'Stop', sessionId: 'focus-fixture',
    occurredAt: new Date().toISOString(), turnId,
  });
  const beforeFocusOptIn = await routeAgentEvent(event('before-opt-in'), home);
  assert.equal(beforeFocusOptIn.delivery, 'queued');
  runCli(env, 'alerts', 'settings', 'suppressWhenEditorFocused=true');
  assert.equal(await claimAlert(beforeFocusOptIn.id, home), undefined);
  assert.equal((await readAlerts(home)).history[0].delivery, 'focused');

  await firstEditor.clear();
  assert.equal((await routeAgentEvent(event('one-editor-left'), home)).delivery, 'focused');
  assert.equal(await hasFocusedEditor(home, Date.now() + 11_000), false);
  await secondEditor.clear();
  assert.equal((await routeAgentEvent(event('no-editor-left'), home)).delivery, 'queued');

  const exited = spawnSync(process.execPath, ['--version'], { env, encoding: 'utf8' });
  assert.equal(exited.status, 0);
  const stale = join(home, 'editor-focus', `${exited.pid}-${randomUUID()}.focus`);
  await writeFile(stale, '');
  assert.equal(await hasFocusedEditor(home), false);
  await assert.rejects(stat(stale), { code: 'ENOENT' });
});

test('busy tool activity preserves another session and its turn duration', async t => {
  const { home, env } = await tempHome(t);
  const { readSessionEvents } = require('../dist/runtime/session-store');
  const now = Date.now();
  const prompt = { provider: 'codex', sessionId: 'quiet', turnId: 'quiet-turn', kind: 'agent.active',
    sourceEvent: 'UserPromptSubmit', occurredAt: new Date(now - 86_400_000).toISOString() };
  await storeEvent(prompt, home);
  for (let index = 0; index < 350; index++) {
    await storeEvent({ provider: 'codex', sessionId: 'busy', kind: 'agent.active', sourceEvent: 'PostToolUse',
      occurredAt: new Date(now + index).toISOString(), toolCallId: `call-${index}` }, home);
  }
  const sessions = runCli(env, 'sessions');
  assert.equal(sessions.find(row => row.sessionId === 'quiet').status, 'active');
  assert.equal(sessions.find(row => row.sessionId === 'busy').trail.length, 5);
  assert.ok((await readSessionEvents({ provider: 'codex', sessionId: 'busy' }, home)).length < 25);

  runCli(env, 'alerts', 'settings', 'desktopEnabled=true', 'minimumDurationSeconds=10');
  const completion = { ...prompt, kind: 'agent.finished', sourceEvent: 'Stop', occurredAt: new Date(now - 86_399_000).toISOString() };
  await storeEvent(completion, home);
  assert.equal((await routeAgentEvent(completion, home)).delivery, 'short-turn');
});

test('Antigravity completion timing and Live dismissal use the first invocation', async t => {
  const { home, env } = await tempHome(t);
  const { normalizeHook } = require('../dist/runtime/hooks/events');
  const { AntigravityHookAdapter } = require('../dist/runtime/hooks/antigravity');
  const { dismissSession, readSessions } = require('../dist/runtime/live');
  const { readSessionEvents } = require('../dist/runtime/session-store');
  const adapter = new AntigravityHookAdapter();
  const start = Date.now() - 30_000;
  const time = offset => new Date(start + offset).toISOString();
  const base = { conversationId: 'invocation-timing' };
  const invocation = (index, step, offset) => adapter.normalizeEvent('PreInvocation', {
    ...base, hookEventName: 'PreInvocation', invocationNum: index, initialNumSteps: step,
  }, () => time(offset));
  const stop = offset => adapter.normalizeEvent('Stop', { ...base, hookEventName: 'Stop', fullyIdle: true }, () => time(offset));
  const first = invocation(0, 5, 0);
  assert.equal(first.startsTurn, true);
  assert.equal(normalizeHook('antigravity', 'PreInvocation', { ...base, invocationNum: 2 }).startsTurn, false);
  runCli(env, 'alerts', 'settings', 'desktopEnabled=true', 'minimumDurationSeconds=10');
  await storeEvent(first, home);
  // Older runtimes recorded the invocation identity without the turn flag.
  const { startsTurn: _startsTurn, ...legacy } = invocation(1, 6, 18_100);
  await storeEvent(legacy, home);
  for (let index = 2; index <= 52; index++) {
    await storeEvent(invocation(index, 5 + index, 18_000 + index * 100), home);
  }
  const stored = await readSessionEvents(first, home);
  assert.ok(stored.length <= 17);
  assert.equal(stored[0].occurredAt, first.occurredAt);
  const completed = stop(25_000);
  await storeEvent(completed, home);
  assert.equal((await routeAgentEvent(completed, home)).delivery, 'queued');
  const [finished] = await readSessions(home, []);
  assert.equal(finished.turnStartedAt, first.occurredAt);

  await dismissSession(finished, home);
  await storeEvent(invocation(53, 58, 26_000), home);
  assert.deepEqual(await readSessions(home, []), []);
  const next = invocation(0, 59, 27_000);
  await storeEvent(next, home);
  const [reopened] = await readSessions(home, []);
  assert.equal(reopened.turnStartedAt, next.occurredAt);
  assert.equal(reopened.status, 'active');
  const quickCompletion = stop(29_000);
  await storeEvent(quickCompletion, home);
  assert.equal((await routeAgentEvent(quickCompletion, home)).delivery, 'short-turn');
});

test('Live correlates titles, projects, and context by session and keeps sensitive input out of persisted activity', async t => {
  const { home, env } = await tempHome(t);
  const messages = [];
  const clock = manualClock();
  const panel = activityPanel(t, env, message => messages.push(message), undefined, undefined, clock);

  const codexDirectory = join(env.CODEX_HOME, 'sessions', '2026', '11', '30');
  const claudeDirectory = join(env.CLAUDE_CONFIG_DIR, 'projects', 'fixture project');
  await Promise.all([mkdir(codexDirectory, { recursive: true }), mkdir(claudeDirectory, { recursive: true })]);
  const codexLine = message => ({ type: 'event_msg', payload: { type: 'user_message', message } });
  await writeFile(join(codexDirectory, 'rollout-2026-11-30T10-00-00-codex-title.jsonl'), [
    codexLine('<environment_context>private fixture</environment_context>'),
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text',
      text: '<ide_opened_file>private fixture</ide_opened_file>\n<USER_REQUEST>Review the build for person@example.com\nand summarize the differences</USER_REQUEST>' }] } },
    codexLine('Second Codex prompt'),
  ].map(line => JSON.stringify(line)).join('\n'));
  const fakeCredential = 'AKIA' + 'A'.repeat(16);
  await writeFile(join(claudeDirectory, 'claude-title.jsonl'), [
    { type: 'user', message: { role: 'user', content: '<system-reminder>private fixture</system-reminder>' } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'tool output' }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: `Investigate ${fakeCredential} ${'a'.repeat(100)}` }] } },
    { type: 'user', content: 'Second Claude prompt' },
  ].map(line => JSON.stringify(line)).join('\n'));
  await hook(cli, env, 'codex', { hook_event_name: 'UserPromptSubmit', session_id: 'codex-title', turn_id: 'turn-1',
    cwd: 'D:\\private-parent\\Fixture project\\' });
  await hook(cli, env, 'claude', { hook_event_name: 'UserPromptSubmit', session_id: 'claude-title', transcript_path: join(home, 'ignored.jsonl'),
    cwd: '/home/private-parent/Claude fixture' });
  await hook(cli, env, 'codex', { hook_event_name: 'Stop', session_id: 'codex-title', turn_id: 'turn-1' });
  panel.selectTab('live');
  panel.setVisible(true);
  const lastLive = () => messages.findLast(message => message.type === 'live:update');
  const withTitles = await eventually(() => {
    const rows = lastLive()?.rows;
    return rows?.some(row => row.displayTitle) ? rows : undefined;
  });
  assert.equal(withTitles.find(row => row.provider === 'codex').displayTitle, 'Review the build for [email] and summarize the differences');
  const contextCandidates = [{ provider: 'codex', sessionId: 'codex-title' }];
  assert.equal((await panel.readTitles(contextCandidates)).get('codex:codex-title'), 'Review the build for [email] and summarize the differences');
  const published = messages.filter(message => message.type === 'live:update').length;
  await clock.advance(5001);
  assert.equal(messages.filter(message => message.type === 'live:update').length, published);
  const claudeTitle = withTitles.find(row => row.provider === 'claude').displayTitle;
  assert.ok(claudeTitle.startsWith('Investigate [redacted]') && claudeTitle.endsWith('…'));
  assert.equal(claudeTitle.length, 80);
  const rows = runCli(env, 'sessions');
  assert.equal(rows.find(row => row.provider === 'codex').projectLabel, 'Fixture project');
  assert.equal(rows.find(row => row.provider === 'claude').projectLabel, 'Claude fixture');
  assert.doesNotMatch(JSON.stringify(rows), /displayTitle|private-parent/);
  assert.doesNotMatch(JSON.stringify(runCli(env, 'events')), /displayTitle|person@example|private fixture|projectLabel|private-parent/);
  assert.doesNotMatch(JSON.stringify(await readAlerts(home)), /projectLabel|private-parent/);

  const context = (sessionId, usedPercent) => ({
    sessionId, usedPercent, observedAt: new Date().toISOString(), usedTokens: usedPercent, capacityTokens: 100,
  });
  const tracked = context('codex-title', 42);
  panel.updateContext({ provider: 'codex', status: 'available', context: {
    active: tracked, conversations: [tracked, context('claude-title', 91)],
  } });
  await eventually(() => lastLive()?.rows.some(row => row.provider === 'codex' && row.contextPercent === 42));
  assert.equal(lastLive().rows.find(row => row.provider === 'claude').contextPercent, undefined);
  panel.updateContext({ provider: 'codex', status: 'unavailable' });
  await eventually(() => lastLive()?.rows.every(row => row.contextPercent === undefined));
  panel.updateContext({ provider: 'claude', status: 'available', context: context('claude-title', 37) });
  await eventually(() => lastLive()?.rows.some(row => row.provider === 'claude' && row.contextPercent === 37));
  assert.equal(lastLive().rows.find(row => row.provider === 'codex').contextPercent, undefined);
  panel.updateContext({ provider: 'claude', status: 'available', context: { usedPercent: 81, capacityTokens: 100 } });
  await eventually(() => lastLive()?.rows.every(row => row.contextPercent === undefined));

  const index = join(env.CODEX_HOME, 'session_index.jsonl');
  await writeFile(index, [
    { id: 'another-session', thread_name: 'Unrelated title' },
    { id: 'codex-title', thread_name: 'Old name' },
    { id: 'codex-title', thread_name: 'Review person@example.com in D:\\Private Area\\Repo' },
  ].map(record => JSON.stringify(record)).concat('{', '').join('\n'));
  await clock.advance(5001);
  await eventually(() => lastLive()?.rows.some(row => row.displayTitle === 'Review [email] in [path]'));
  assert.equal((await panel.readTitles(contextCandidates)).get('codex:codex-title'), 'Review [email] in [path]');
  assert.doesNotMatch(JSON.stringify(lastLive()), /Private Area|Old name|Unrelated title/);

  panel.setTitleOptions(true, false);
  await eventually(() => lastLive()?.rows.some(row => row.displayTitle?.includes('person@example.com')));
  panel.setTitleOptions(false, true);
  assert.equal(await panel.readTitles(contextCandidates), undefined);
  await eventually(() => lastLive()?.rows.every(row => row.displayTitle === undefined));
});
