const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { mkdir, readFile, readdir, stat, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { readAlerts, toggleAlertSnooze, updateAlertSettings } = require('../dist/runtime/alerts/store');
const { claimAlert, routeAgentEvent, routeRelayJob } = require('../dist/runtime/alerts/router');
const { queueDesktopAlert } = require('../dist/runtime/alerts/desktop');
const { EditorFocusLease, hasFocusedEditor } = require('../dist/runtime/focus');
const { recentEvents, storeEvent } = require('../dist/runtime/event-store');
const { eventually, preloadLauncher } = require('./helpers/fixture.cjs');
const { cli, tempHome, runCli, hook } = require('./helpers/activity.cjs');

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
    settings: { desktopEnabled: true, futureSetting: false },
  }));
  const { settings, history } = await readAlerts(home);
  assert.deepEqual(history.map(entry => entry.id), ['fixture']);
  assert.equal(Object.hasOwn(history[0].event, 'prompt'), false);
  assert.equal(settings.desktopEnabled, true);
  assert.equal(settings.quotaReset, true);
  assert.equal(settings.relayJob, true);
  assert.equal(Object.hasOwn(settings, 'futureSetting'), false);
  await assert.rejects(updateAlertSettings({ futureSetting: true }, home), /Unknown alert setting/);
  await updateAlertSettings({ muted: true }, home);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).settings.futureSetting, false);
});

test('timed and indefinite snooze suppress delivery and preserve the mute setting', async t => {
  const { home, env } = await tempHome(t);
  await updateAlertSettings({ desktopEnabled: true }, home);
  const now = Date.now();
  const event = { kind: 'relay.job', provider: 'antigravity', route: 'agy', jobId: '0123456789abcdef',
    status: 'failed', occurredAt: new Date(now).toISOString() };
  const queued = await routeRelayJob(event, home);
  assert.equal(queued.delivery, 'queued');
  await assert.rejects(toggleAlertSnooze(0, home), /positive whole number/);
  const snoozed = await toggleAlertSnooze(15, home, () => now);
  assert.equal(snoozed.muted, false);
  assert.equal(snoozed.snoozedUntil, new Date(now + 15 * 60_000).toISOString());
  assert.equal(await claimAlert(queued.id, home), undefined);
  assert.equal((await readAlerts(home)).history[0].delivery, 'muted');
  assert.equal((await routeRelayJob({ ...event, jobId: '1123456789abcdef' }, home)).delivery, 'muted');
  const ended = await toggleAlertSnooze(undefined, home, () => now);
  assert.equal(ended.muted, false);
  assert.equal((await readAlerts(home)).settings.snoozedUntil, undefined);
  await toggleAlertSnooze(1, home, () => now - 60_000);
  assert.equal((await routeRelayJob({ ...event, jobId: '2123456789abcdef' }, home)).delivery, 'queued');
  assert.equal((await toggleAlertSnooze(undefined, home, () => now)).muted, true);
  assert.equal((await toggleAlertSnooze('indefinite', home)).muted, true);
  assert.equal((await toggleAlertSnooze(undefined, home)).muted, true);
  await updateAlertSettings({ muted: false, sound: true }, home);
  await toggleAlertSnooze('indefinite', home, () => now - 7 * 24 * 60 * 60_000);
  const indefinite = runCli(env, 'alerts').settings;
  assert.equal(indefinite.snoozedUntil, 'indefinite');
  assert.equal(indefinite.sound, true);
  await hook(cli, env, 'claude', { hook_event_name: 'Stop', session_id: 'indefinite-snooze' });
  assert.equal((await readAlerts(home)).history.find(record => record.event.sessionId === 'indefinite-snooze')?.delivery, 'muted');
  assert.equal((await routeRelayJob({ ...event, jobId: '3123456789abcdef' }, home)).delivery, 'muted');
  assert.equal((await toggleAlertSnooze(undefined, home)).muted, false);
  assert.equal((await readAlerts(home)).settings.snoozedUntil, undefined);
  assert.equal((await routeRelayJob({ ...event, jobId: '4123456789abcdef' }, home)).delivery, 'queued');
});

test('Relay outcomes deduplicate by job and status and can be claimed only once', async t => {
  const { home } = await tempHome(t);
  await updateAlertSettings({ desktopEnabled: true }, home);
  const event = { kind: 'relay.job', provider: 'antigravity', route: 'agy', jobId: '0123456789abcdef',
    status: 'failed', occurredAt: new Date().toISOString() };
  const routed = await Promise.all([routeRelayJob(event, home), routeRelayJob(event, home)]);
  const queued = routed.filter(alert => alert?.delivery === 'queued');
  assert.equal(queued.length, 1);
  assert.deepEqual((await readAlerts(home)).history.map(alert => alert.event), [event]);
  const { id } = queued[0];
  const claims = await Promise.all([claimAlert(id, home), claimAlert(id, home)]);
  assert.equal(claims.filter(Boolean).length, 1);
  await updateAlertSettings({ relayJob: false }, home);
  assert.equal((await routeRelayJob({ ...event, status: 'completed' }, home)).delivery, 'filtered');
  assert.equal((await readAlerts(home)).history.length, 2);
});

test('desktop queue records failed delivery when the launcher or its Node executable is missing', async t => {
  const { home } = await tempHome(t);
  await updateAlertSettings({ desktopEnabled: true }, home);
  const runtime = join(home, 'runtime');
  await mkdir(runtime);
  await writeFile(join(runtime, 'current.json'), JSON.stringify({
    release: 'a'.repeat(64), version: '0.1.0', node: join(home, 'missing', 'node.exe'),
  }));
  for (const [index, launcherExists] of [false, true].entries()) {
    if (launcherExists) await writeFile(join(home, 'launcher.cjs'), '');
    const alert = await routeRelayJob({ kind: 'relay.job', provider: 'codex', route: 'codex',
      jobId: `0123456789abcde${index}`, status: 'failed', occurredAt: new Date().toISOString() }, home);
    assert.equal(alert.delivery, 'queued');
    await queueDesktopAlert(alert.id, home);
    assert.equal((await readAlerts(home)).history.find(entry => entry.id === alert.id).delivery, 'failed');
  }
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
