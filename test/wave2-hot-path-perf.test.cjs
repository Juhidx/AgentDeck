const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { Worker } = require('node:worker_threads');
const { JSDOM } = require('jsdom');
const { AnalyticsTimeline } = require('../dist/shared/analytics-timeline');
const { emptyUsageBucket } = require('../dist/shared/analytics-buckets');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences');
const { AnalyticsWorkerClient } = require('../dist/runtime/analytics/worker-client');
const { HookDispatcher } = require('../dist/runtime/hooks/dispatch');
const { defaultHookBeatRegistry } = require('../dist/runtime/hooks/beat-handlers');
const { listCodexRollouts, recentCodexRollouts } = require('../dist/runtime/sources/codex-source');
const { temporaryHomes } = require('./helpers/hooks.cjs');
const { EventEmitter, loadExtensionModule } = require('./helpers/vscode.cjs');

function usageBucket(inputTokens, outputTokens = 10, turns = 1) {
  const totalTokens = inputTokens + outputTokens;
  return {
    ...emptyUsageBucket(),
    turns,
    sessions: 1,
    inputTokens,
    outputTokens,
    pricedTokens: totalTokens,
    totalTokens,
    byModel: {
      'gpt-5.4': { tokens: totalTokens, turns, costUsd: 0 },
    },
  };
}

test('AnalyticsTimeline UTC fast path and non-UTC DST / half-hour offsets project accurately', () => {
  const buckets = {
    '2026-03-08T06': usageBucket(100), // 01:00 EST -> 03:00 EDT transition boundary
    '2026-03-08T07': usageBucket(200), // 03:00 EDT (post spring-forward)
    '2026-11-01T05': usageBucket(300), // 01:00 EDT (first 1am)
    '2026-11-01T06': usageBucket(400), // 01:00 EST (second 1am after fall-back)
    '2026-03-07': usageBucket(500), // daily bucket spanning two local days in non-UTC zones
  };

  // UTC fast path: exact hours, zero approximation, O(1) includes() boundaries
  const utcNow = Date.parse('2026-03-08T12:00:00.000Z');
  const utc = new AnalyticsTimeline(buckets, { timeZone: 'UTC', now: utcNow });
  assert.equal(utc.timeZone, 'UTC');
  assert.equal(utc.asOfDay, '2026-03-08');
  const utcMar8 = utc.day('2026-03-08');
  assert.equal(utcMar8.approximate, false);
  assert.equal(utcMar8.hourlyAvailable, true);
  assert.equal(utcMar8.hours[6].usage.inputTokens, 100);
  assert.equal(utcMar8.hours[7].usage.inputTokens, 200);
  assert.equal(utc.day('2026-03-07').hourlyAvailable, false);
  assert.equal(utc.day('2026-03-07').approximate, false);
  assert.equal(utc.includes(Date.parse('2026-03-08T00:00:00.000Z'), 'today'), true);
  assert.equal(utc.includes(Date.parse('2026-03-08T23:59:59.999Z'), 'today'), true);
  assert.equal(utc.includes(Date.parse('2026-03-07T23:59:59.999Z'), 'today'), false);
  assert.equal(utc.includes(Date.parse('2026-03-09T00:00:00.000Z'), 'today'), false);
  assert.equal(utc.includes(Date.parse('2026-03-02T00:00:00.000Z'), '7d'), true);
  assert.equal(utc.includes(Date.parse('2026-03-01T23:59:59.999Z'), '7d'), false);

  // America/New_York: spring forward skips 02:00, fall back merges both 01:00 hours
  const ny = new AnalyticsTimeline(buckets, { timeZone: 'America/New_York', now: Date.parse('2026-11-01T15:00:00.000Z') });
  const nySpring = ny.day('2026-03-08');
  assert.equal(nySpring.hourlyAvailable, true);
  assert.equal(nySpring.hours[1].usage.inputTokens, 100);
  assert.equal(nySpring.hours[2].usage.inputTokens, 0);
  assert.equal(nySpring.hours[3].usage.inputTokens, 200);
  const nyFall = ny.day('2026-11-01');
  assert.equal(nyFall.hours[1].usage.inputTokens, 700);
  assert.equal(ny.day('2026-03-07').hourlyAvailable, false);
  assert.equal(ny.day('2026-03-07').approximate, true);
  assert.equal(ny.day('2026-03-06').hourlyAvailable, false);
  assert.equal(ny.day('2026-03-06').approximate, true);

  // Asia/Kolkata (+05:30): hourly UTC bucket spans two local hours -> approximate = true
  const kolkata = new AnalyticsTimeline({ '2026-03-08T06': usageBucket(123) }, { timeZone: 'Asia/Kolkata', now: utcNow });
  const kolkataDay = kolkata.day('2026-03-08');
  assert.equal(kolkataDay.approximate, true);
  assert.equal(kolkataDay.hourlyAvailable, true);
  assert.equal(kolkataDay.usage.inputTokens, 123);
  assert.equal(kolkataDay.hours[12].usage.inputTokens, 123);
});

test('AnalyticsWorkerClient avoids spawning a worker thread on warm unchanged scans and spawns on change', async t => {
  const { home } = await temporaryHomes(t);
  const root = join(home, 'claude-projects');
  await fs.mkdir(root, { recursive: true });
  const relativePath = 'session-1.jsonl';
  const fullPath = join(root, relativePath);
  const line1 = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-03-08T10:00:00.000Z',
    sessionId: 'sess-1',
    requestId: 'req-1',
    message: { id: 'msg-1', model: 'claude-sonnet-4-6', usage: { input_tokens: 42, output_tokens: 18 } },
  }) + '\n';
  await fs.writeFile(fullPath, line1, 'utf8');

  const handle = 'a'.repeat(64);
  const identityNamespace = 'b'.repeat(64);
  let workerSpawns = 0;
  const client = new AnalyticsWorkerClient(undefined, (workerEntry, request) => {
    workerSpawns++;
    return new Worker(workerEntry, { workerData: request, env: {}, execArgv: [] });
  });

  // Cold scan must spawn a worker and decode the record
  const cold = await client.scan({
    root,
    files: [{ handle, relativePath }],
    previous: {},
    claude: { identityNamespace, analyzeContent: true },
  });
  assert.equal(workerSpawns, 1);
  assert.equal(cold.files[handle].claude.records.length, 1);
  assert.deepEqual(cold.files[handle].claude.inputs, []);

  // Warm unchanged scan must NOT spawn any worker thread and must emit complete progress
  const progressEvents = [];
  const warm = await client.scan(
    {
      root,
      files: [{ handle, relativePath }],
      previous: { [handle]: cold.files[handle].cursor },
      claude: { identityNamespace, analyzeContent: true },
    },
    undefined,
    progress => progressEvents.push(progress),
  );
  assert.equal(workerSpawns, 1, 'warm unchanged scan must spawn 0 additional worker threads');
  assert.equal(warm.bytesRead, 0);
  assert.equal(warm.budgetExhausted, false);
  assert.equal(warm.files[handle].completeLines, 0);
  assert.equal(warm.files[handle].reset, false);
  assert.deepEqual(warm.files[handle].claude, { records: [], projects: {}, inputs: [] });
  assert.deepEqual(progressEvents.at(-1), { state: 'complete', filesCompleted: 1, filesTotal: 1, bytesRead: 0 });

  // Appending to the file must fall back to spawning a worker thread and decode the new line
  const line2 = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-03-08T10:05:00.000Z',
    sessionId: 'sess-1',
    requestId: 'req-2',
    message: { id: 'msg-2', model: 'claude-sonnet-4-6', usage: { input_tokens: 99, output_tokens: 11 } },
  }) + '\n';
  await fs.appendFile(fullPath, line2, 'utf8');
  const incremental = await client.scan({
    root,
    files: [{ handle, relativePath }],
    previous: { [handle]: warm.files[handle].cursor },
    claude: { identityNamespace, analyzeContent: true },
  });
  assert.equal(workerSpawns, 2, 'appended file must trigger worker scan');
  assert.equal(incremental.files[handle].claude.records.length, 1);
  assert.equal(incremental.files[handle].claude.records[0].tokens[0], 99);
});

test('hook-dispatch bundle excludes config migration code and dispatches all 5 providers', async () => {
  const bundleSource = await fs.readFile(join(__dirname, '..', 'dist', 'runtime', 'hook-dispatch.js'), 'utf8');
  assert.doesNotMatch(bundleSource, /smol-toml|LegacyHookMatcher|GroupedJsonHookAdapter|HookMigrationService/);

  assert.equal(defaultHookBeatRegistry.get('codex').inputTimeoutMs('SessionEnd'), 1000);
  assert.equal(defaultHookBeatRegistry.get('codex').inputTimeoutMs('Interrupt'), 1000);
  assert.equal(defaultHookBeatRegistry.get('codex').inputTimeoutMs('PostToolUse'), 1500);

  const outputs = [];
  const stored = [];
  let nextInput = {};
  const dispatcher = new HookDispatcher(undefined, {
    writeStdout: text => outputs.push(text),
    readInput: async () => nextInput,
    store: async event => { stored.push(event); },
    notify: async () => {},
  });

  nextInput = { hook_event_name: 'Interrupt', session_id: 'codex-1' };
  await dispatcher.dispatch('codex', 'Interrupt');

  nextInput = { hook_event_name: 'Notification', session_id: 'claude-1', notification_type: 'idle_prompt' };
  await dispatcher.dispatch('claude', 'Notification');

  nextInput = { hookEventName: 'PostToolUse', conversationId: 'agy-1', toolCall: { id: 'tool-1' } };
  await dispatcher.dispatch('antigravity', 'PostToolUse');

  nextInput = { hook_event_name: 'subagentStart', conversation_id: 'cur-parent', subagent_id: 'cur-child' };
  await dispatcher.dispatch('cursor', 'subagentStart');

  nextInput = { hook_event_name: 'Stop', session_id: 'kimi-1' };
  await dispatcher.dispatch('kimi', 'Stop');

  assert.deepEqual(outputs, ['{}\n', '{"permission":"allow"}\n']);
  assert.deepEqual(
    stored.map(event => [event.provider, event.kind, event.sessionId, event.parentSessionId ?? null]),
    [
      ['codex', 'agent.interrupted', 'codex-1', null],
      ['claude', 'agent.idle', 'claude-1', null],
      ['antigravity', 'agent.active', 'agy-1', null],
      ['cursor', 'session.started', 'cur-child', 'cur-parent'],
      ['kimi', 'agent.finished', 'kimi-1', null],
    ],
  );
});

test('parallel Codex rollout discovery preserves newest-date order and finds resumed old-folder rollouts', async t => {
  const { home } = await temporaryHomes(t);
  const sessions = join(home, 'codex-sessions');
  const created = [];

  // Create 20 day folders across 2 years (40 files total) to exercise 16-way readdir and 32-way lstat pools
  for (let index = 0; index < 20; index++) {
    const year = index < 10 ? '2025' : '2026';
    const day = String((index % 10) + 1).padStart(2, '0');
    const dir = join(sessions, year, '03', day);
    await fs.mkdir(dir, { recursive: true });
    for (const suffix of ['a', 'b']) {
      const filePath = join(dir, `rollout-${year}-03-${day}T10-00-00-sess-${index}-${suffix}.jsonl`);
      await fs.writeFile(filePath, '{}\n', 'utf8');
      const mtime = new Date(Date.UTC(Number(year), 2, (index % 10) + 1, 10, suffix === 'a' ? 0 : 1, 0));
      await fs.utimes(filePath, mtime, mtime);
      created.push(filePath);
    }
  }

  // Touch a rollout in the oldest folder (2025/03/01) so it simulates a resumed session written "just now"
  const resumed = join(sessions, '2025', '03', '01', 'rollout-2025-03-01T10-00-00-sess-0-a.jsonl');
  const future = new Date(Date.UTC(2026, 11, 1, 0, 0, 0));
  await fs.utimes(resumed, future, future);

  const listed = await listCodexRollouts(sessions);
  assert.equal(listed.length, 40);
  assert.ok(listed[0].includes(join('2026', '03', '10')), 'newest date folder must come first');
  assert.ok(listed.at(-1).includes(join('2025', '03', '01')), 'oldest date folder must come last');
  assert.equal((await listCodexRollouts(sessions, 5)).length, 5);

  const recent = await recentCodexRollouts(sessions, 5);
  assert.equal(recent.length, 5);
  assert.equal(recent[0], resumed, 'resumed rollout in an older YYYY/MM/DD folder must rank first by mtime');

  // Equal-mtime tie-breaking must be deterministic regardless of async lstat completion order.
  const tieDir = join(home, 'codex-ties', '2026', '03', '10');
  await fs.mkdir(tieDir, { recursive: true });
  const tieA = join(tieDir, 'rollout-2026-03-10T10-00-00-a.jsonl');
  const tieB = join(tieDir, 'rollout-2026-03-10T10-00-00-b.jsonl');
  const tieC = join(tieDir, 'rollout-2026-03-10T10-00-00-c.jsonl');
  const sameTime = new Date(Date.UTC(2026, 2, 10, 10, 0, 0));
  for (const p of [tieC, tieA, tieB]) {
    await fs.writeFile(p, '{}\n', 'utf8');
    await fs.utimes(p, sameTime, sameTime);
  }
  assert.deepEqual(await recentCodexRollouts(join(home, 'codex-ties'), 2), [tieA, tieB]);
});

test('AnalyticsWorkerClient handles partial prev.content hashing and unchanged Codex .jsonl.zst warm scans', async t => {
  const { home } = await temporaryHomes(t);
  const root = join(home, 'codex-sessions');
  await fs.mkdir(root, { recursive: true });

  const jsonlPath = join(root, 'rollout-1.jsonl');
  await fs.writeFile(jsonlPath, '{"type":"session_meta","payload":{"id":"s1"}}\n', 'utf8');
  const jsonlStat = await fs.lstat(jsonlPath);

  const zstPath = join(root, 'rollout-2.jsonl.zst');
  await fs.writeFile(zstPath, Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
  const zstStat = await fs.lstat(zstPath);

  const h1 = '1'.repeat(64);
  const h2 = '2'.repeat(64);
  let workerSpawns = 0;
  const client = new AnalyticsWorkerClient(undefined, (workerEntry, request) => {
    workerSpawns++;
    return new Worker(workerEntry, { workerData: request, env: {}, execArgv: [] });
  });

  // Unchanged Codex .jsonl.zst with byteOffset === size must use the zero-worker warm fast path.
  const zstWarm = await client.scan({
    root,
    files: [{ handle: h2, relativePath: 'rollout-2.jsonl.zst' }],
    previous: { [h2]: { dev: zstStat.dev, ino: zstStat.ino, size: zstStat.size, mtimeMs: zstStat.mtimeMs, byteOffset: zstStat.size } },
    codex: { previous: { [h2]: { sessionId: 'archived-1' } } },
  });
  assert.equal(workerSpawns, 0, 'unchanged Codex .jsonl.zst should take zero-worker warm fast path');
  assert.equal(zstWarm.files[h2].codex.state.sessionId, 'archived-1');

  // Partial prev.content without digest MUST fall back to worker even when verifyCopies is false.
  const partial = await client.scan({
    root,
    files: [{ handle: h1, relativePath: 'rollout-1.jsonl' }],
    previous: {
      [h1]: {
        dev: jsonlStat.dev,
        ino: jsonlStat.ino,
        size: jsonlStat.size,
        mtimeMs: jsonlStat.mtimeMs,
        byteOffset: jsonlStat.size,
        content: { offset: 0 },
      },
    },
    codex: { previous: {} },
  });
  assert.equal(workerSpawns, 1, 'partial prev.content without digest must spawn worker to finish hashing');
  assert.ok(partial.files[h1].cursor.content?.digest, 'worker should complete content digest');
});

test('CompareView invalidates cached AnalyticsTimeline across local midnight in non-UTC timeZones', t => {
  const disposal = new EventEmitter();
  const messages = new EventEmitter();
  const viewState = new EventEmitter();
  const panel = {
    viewColumn: 1,
    visible: true,
    disposed: false,
    reveal() {},
    dispose() { this.disposed = true; disposal.fire(); },
    onDidDispose: disposal.event,
    onDidChangeViewState: viewState.event,
    webview: {
      cspSource: 'https://fixture.invalid',
      asWebviewUri: path => path,
      onDidReceiveMessage: messages.event,
      postMessage: () => Promise.resolve(true),
    },
  };
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 },
    window: { createWebviewPanel: () => panel },
  });
  const analytics = new AnalyticsPanel('extension', () => true, { createReader: () => ({ dispose() {} }) });
  t.after(() => analytics.dispose());
  analytics.open();

  const { window } = new JSDOM(panel.webview.html, { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => window.close());
  // 2026-03-08T14:59:00Z = 2026-03-08 23:59 Asia/Tokyo; 2026-03-08T15:01:00Z = 2026-03-09 00:01 Asia/Tokyo (same UTC date!).
  let fakeNow = Date.parse('2026-03-08T14:59:00.000Z');
  window.Date.now = () => fakeNow;
  window.acquireVsCodeApi = () => ({ postMessage() {}, setState() {} });
  window.eval(readFileSync(join(__dirname, '../media/analytics/analytics.js'), 'utf8'));
  const send = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  const { document } = window;

  const buckets = {
    '2026-03-08T10': usageBucket(111, 0, 1), // 2026-03-08 19:00 JST (day 1 in Tokyo)
    '2026-03-08T15': usageBucket(222, 0, 1), // 2026-03-09 00:00 JST (day 2 in Tokyo, same UTC day!)
  };
  send({
    type: 'analytics:init',
    activeProvider: 'compare',
    activeAccountId: 'all',
    activeTab: 'today',
    snapshots: {
      codex: {
        provider: 'codex',
        capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
        buckets,
      },
    },
    accountsByProvider: { codex: [], claude: [], antigravity: [] },
    preferences: { ...defaultAnalyticsPreferences(), compactNumbers: false, timeZone: 'Asia/Tokyo' },
  });

  const todayValue = () => {
    const dts = [...document.querySelectorAll('.compare-stat dt')];
    const dt = dts.find(el => el.textContent === 'Today');
    return dt?.nextElementSibling?.textContent;
  };
  assert.equal(todayValue(), '111');

  // Advance 2 minutes across Tokyo midnight while UTC date is still 2026-03-08, then re-render preserving buckets reference.
  fakeNow = Date.parse('2026-03-08T15:01:00.000Z');
  document.querySelector('[data-focus-id="compare-section-projects"]').click();
  document.querySelector('[data-focus-id="compare-section-overview"]').click();
  assert.equal(todayValue(), '222', 'CompareView must refresh timeline after target timeZone midnight even when UTC day is unchanged');
});
