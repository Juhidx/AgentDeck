const assert = require('node:assert/strict');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { sessionRows } = require('../dist/shared/sessions');
const { liveWorkerTree } = require('../dist/shared/live-tree');
const { readAlerts } = require('../dist/runtime/alerts/store');
const { routeAgentEvent } = require('../dist/runtime/alerts/router');
const { eventChangePath, storeEvent } = require('../dist/runtime/event-store');
const { eventually } = require('./helpers/fixture.cjs');
const { cli, tempHome, runCli, activityPanel, hook, manualClock } = require('./helpers/activity.cjs');

test('activity saves after hiding, reruns a busy poll, and releases its timers on disposal', async t => {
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
  const saved = panel.patchAlertSettings({ muted: true });
  panel.setVisible(false);
  assert.equal((await saved).muted, true);
  await assert.rejects(panel.patchAlertSettings({ muted: 'invalid' }), /boolean/);
  assert.equal((await readAlerts(home)).settings.muted, true);
  panel.setVisible(true);
  await eventually(() => clock.scheduled());
  panel.dispose();
  assert.equal(clock.scheduled(), false);
  assert.equal(await panel.readTitles([{ provider: 'codex', sessionId: 'session' }]), undefined);
  panel.setVisible(true);
  assert.equal(clock.scheduled(), false);
});

test('status tracking sees agent activity and mute changes with the sidebar closed', async t => {
  const { home, env } = await tempHome(t);
  const clock = manualClock();
  const messages = [];
  const statuses = [];
  const panel = activityPanel(t, env, message => messages.push(message), undefined, { read: async () => [] }, clock);
  panel.trackStatus(status => statuses.push(status));
  const event = { provider: 'codex', sessionId: 'status-bar-session', occurredAt: new Date(clock.now()).toISOString() };
  await storeEvent({ ...event, kind: 'agent.active', sourceEvent: 'UserPromptSubmit' }, home);
  await clock.advance(5000);
  assert.deepEqual(statuses.at(-1), { activeCount: 1, muted: false });
  assert.deepEqual(messages, []);
  await panel.toggleSnooze();
  assert.deepEqual(statuses.at(-1), { activeCount: 1, muted: true });

  const finishedAt = new Date(clock.now()).toISOString();
  await storeEvent({ ...event, occurredAt: finishedAt, kind: 'agent.finished', sourceEvent: 'Stop' }, home);
  await clock.advance(5000);
  assert.deepEqual(statuses.at(-1), { activeCount: 0, muted: true });
  await panel.toggleSnooze(1);
  assert.deepEqual(statuses.at(-1), { activeCount: 0, muted: true, snoozedUntil: new Date(clock.now() + 60_000).toISOString() });
  await clock.advance(60_000);
  assert.deepEqual(statuses.at(-1), { activeCount: 0, muted: true });
  assert.deepEqual(messages, []);
  panel.trackStatus(undefined);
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

test('dashboard activity refreshes on new events and persists only changed alert settings', async t => {
  const { home, env } = await tempHome(t);
  const messages = [];
  const panel = activityPanel(t, env, message => messages.push(message));
  panel.setVisible(true);
  panel.selectTab('alerts');
  await eventually(() => messages.find(message => message.type === 'alerts:update'));
  assert.equal((await panel.patchAlertSettings({ muted: true })).muted, true);
  await Promise.all([panel.patchAlertSettings({ sound: true }), panel.patchAlertSettings({ relayJob: false })]);
  const { settings } = await readAlerts(home);
  assert.equal(settings.muted, true);
  assert.equal(settings.sound, true);
  assert.equal(settings.relayJob, false);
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
