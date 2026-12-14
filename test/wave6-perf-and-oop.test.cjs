const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { buildSync } = require('esbuild');
const { JSDOM } = require('jsdom');
const { AnalyticsTimeline } = require('../dist/shared/analytics-timeline');
const { emptyUsageBucket } = require('../dist/shared/analytics-buckets');
const { ClaudeAnalyticsCollector } = require('../dist/runtime/analytics/claude');
const { isAnalyticsIndex } = require('../dist/runtime/analytics/index-schema');
const { AnalyticsIndexStore } = require('../dist/runtime/analytics/index-store');
const { AnalyticsStateStore } = require('../dist/runtime/analytics/state');
const { AnalyticsWorkerClient } = require('../dist/runtime/analytics/worker-client');
const { mapConcurrent } = require('../dist/runtime/commands/analytics-report');
const { ignoreMissing, ignoreMissingOrTransient } = require('../dist/runtime/files');
const { QuotaCollector } = require('../dist/runtime/quotas/base');
const { AntigravitySubagentReader, readAntigravityContext, readAntigravitySubagentLabels } = require('../dist/runtime/sources/antigravity-transcripts');
const { CodexSubagentReader } = require('../dist/runtime/sources/codex-source');
const { sameLiveRows, sameLiveSessions } = require('../dist/extension/activity');
const { sameRelayHealthUpdate, sameRelayJobsUpdate } = require('../dist/extension/activity-relay');
const { tempDirectory } = require('./helpers/fixture.cjs');
const { temporaryHomes } = require('./helpers/hooks.cjs');
const { EventEmitter, loadExtensionModule, webviewFixture } = require('./helpers/vscode.cjs');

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
      'gpt-5.4': { tokens: totalTokens, turns, costUsd: 1.25 },
    },
  };
}

async function loadWebviewModules(t, html = '<!doctype html><html><body></body></html>') {
  const { window } = new JSDOM(html, { pretendToBeVisual: true });
  const { document } = window;
  const globals = { window, document };
  for (const name of [
    'Element', 'HTMLElement', 'HTMLButtonElement', 'HTMLDetailsElement', 'HTMLFieldSetElement',
    'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement',
    'HTMLTimeElement', 'MessageEvent', 'Option', 'Text', 'performance',
  ]) {
    if (window[name] !== undefined) globals[name] = window[name];
  }
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => {
    window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const directory = await tempDirectory(t, 'AgentDeck Wave6 DOM ');
  await fs.cp(join(__dirname, '../media/modules'), directory, { recursive: true });
  await fs.writeFile(join(directory, 'package.json'), '{"type":"module"}');
  return {
    window,
    document,
    importModule: rel => import(pathToFileURL(join(directory, rel)).href),
  };
}

test('Wave 6 P1: AnalyticsTimeline DST-safe numeric includes() boundaries and deeply frozen read-only usage', () => {
  'use strict';

  // America/New_York spring-forward day (2026-03-08 is 23 hours: 05:00Z -> 04:00Z next day).
  const nySpring = new AnalyticsTimeline(
    { '2026-03-08T10': usageBucket(100) },
    { timeZone: 'America/New_York', now: Date.parse('2026-03-08T16:00:00.000Z') },
  );
  assert.equal(nySpring.asOfDay, '2026-03-08');
  assert.equal(nySpring.includes(Date.parse('2026-03-08T04:59:59.999Z'), 'today'), false);
  assert.equal(nySpring.includes(Date.parse('2026-03-08T05:00:00.000Z'), 'today'), true);
  assert.equal(nySpring.includes(Date.parse('2026-03-09T03:59:59.999Z'), 'today'), true);
  assert.equal(nySpring.includes(Date.parse('2026-03-09T04:00:00.000Z'), 'today'), false);
  // 7d start is 2026-03-02 00:00 EST (05:00Z).
  assert.equal(nySpring.includes(Date.parse('2026-03-02T04:59:59.999Z'), '7d'), false);
  assert.equal(nySpring.includes(Date.parse('2026-03-02T05:00:00.000Z'), '7d'), true);

  // America/New_York fall-back day (2026-11-01 is 25 hours: 04:00Z -> 05:00Z next day).
  const nyFall = new AnalyticsTimeline(
    { '2026-11-01T10': usageBucket(200) },
    { timeZone: 'America/New_York', now: Date.parse('2026-11-01T16:00:00.000Z') },
  );
  assert.equal(nyFall.asOfDay, '2026-11-01');
  assert.equal(nyFall.includes(Date.parse('2026-11-01T03:59:59.999Z'), 'today'), false);
  assert.equal(nyFall.includes(Date.parse('2026-11-01T04:00:00.000Z'), 'today'), true);
  assert.equal(nyFall.includes(Date.parse('2026-11-02T04:59:59.999Z'), 'today'), true);
  assert.equal(nyFall.includes(Date.parse('2026-11-02T05:00:00.000Z'), 'today'), false);
  assert.equal(nyFall.includes(Date.parse('2020-01-01T00:00:00.000Z'), 'all'), true);

  // Fractional offset timezone (+05:30): 2026-03-08 00:00 IST = 2026-03-07T18:30:00Z.
  const kolkata = new AnalyticsTimeline(
    { '2026-03-08T06': usageBucket(300) },
    { timeZone: 'Asia/Kolkata', now: Date.parse('2026-03-08T06:00:00.000Z') },
  );
  assert.equal(kolkata.asOfDay, '2026-03-08');
  assert.equal(kolkata.includes(Date.parse('2026-03-07T18:29:59.999Z'), 'today'), false);
  assert.equal(kolkata.includes(Date.parse('2026-03-07T18:30:00.000Z'), 'today'), true);
  assert.equal(kolkata.includes(Date.parse('2026-03-08T18:29:59.999Z'), 'today'), true);
  assert.equal(kolkata.includes(Date.parse('2026-03-08T18:30:00.000Z'), 'today'), false);

  // Zero-clone read-only views must be deeply frozen so callers cannot mutate cached aggregates.
  const day = nySpring.day('2026-03-08');
  assert.equal(Object.isFrozen(day.usage), true);
  assert.equal(Object.isFrozen(day.usage.byModel), true);
  assert.equal(Object.isFrozen(day.usage.byModel['gpt-5.4']), true);
  assert.throws(() => { day.usage.totalTokens = 999; }, TypeError);
  assert.throws(() => { day.usage.byModel['gpt-5.4'].tokens = 999; }, TypeError);

  const emptyDay = nySpring.day('2026-03-01');
  assert.equal(Object.isFrozen(emptyDay.usage), true);
  assert.throws(() => { emptyDay.usage.turns = 1; }, TypeError);
});

test('Wave 6 P2: Antigravity context cache avoids re-reading unchanged tails and shares activity cache with label lookups', async t => {
  const { home } = await temporaryHomes(t);
  const agyRoot = join(home, 'antigravity');
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const childId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
  const parentDir = join(agyRoot, 'brain', sessionId, '.system_generated', 'logs');
  const childDir = join(agyRoot, 'brain', childId, '.system_generated', 'logs');
  await fs.mkdir(parentDir, { recursive: true });
  await fs.mkdir(childDir, { recursive: true });

  const nowIso = new Date().toISOString();
  const parentTranscript = join(parentDir, 'transcript.jsonl');
  const childTranscript = join(childDir, 'transcript.jsonl');

  const parentLines = [
    JSON.stringify({
      type: 'USER_INPUT',
      created_at: nowIso,
      source: 'USER_EXPLICIT',
      content: 'Start code review',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      model: 'gemini-3-pro',
      usage: { input_tokens: 1200, cache_read_tokens: 300, output_tokens: 200 },
      tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Code Reviewer' } }],
    }),
    JSON.stringify({
      type: 'GENERIC',
      created_at: nowIso,
      content: `Started subagent ${childId}`,
    }),
  ].join('\n') + '\n';
  const childLines = [
    JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      created_at: nowIso,
      content: `[Message] sender=${sessionId} content=Review changes`,
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [],
    }),
  ].join('\n') + '\n';

  await fs.writeFile(parentTranscript, parentLines, 'utf8');
  await fs.writeFile(childTranscript, childLines, 'utf8');
  const canonicalParent = await fs.realpath(parentTranscript);

  let contextOpens = 0;
  let parentOpens = 0;
  const origOpen = fs.open;
  t.mock.method(fs, 'open', async (target, ...rest) => {
    const path = String(target);
    if (path === canonicalParent || path === parentTranscript) {
      contextOpens++;
      parentOpens++;
    }
    return origOpen.call(fs, target, ...rest);
  });

  // First context poll reads the file; second identical poll hits conversationContextCache (0 extra opens).
  const firstCtx = await readAntigravityContext([agyRoot]);
  assert.equal(firstCtx?.conversations.length, 1);
  assert.equal(firstCtx?.conversations[0].usedTokens, 1500);
  const opensAfterFirstCtx = contextOpens;
  assert.ok(opensAfterFirstCtx >= 1, 'initial context read must open the transcript file');
  const secondCtx = await readAntigravityContext([agyRoot]);
  assert.equal(secondCtx?.conversations[0].usedTokens, 1500);
  assert.equal(contextOpens, opensAfterFirstCtx, 'unchanged transcript tail must be served from conversationContextCache');

  // Appending invalidates the stamp and re-reads the updated token count.
  await fs.appendFile(parentTranscript, JSON.stringify({
    type: 'PLANNER_RESPONSE',
    created_at: new Date(Date.now() + 1000).toISOString(),
    model: 'gemini-3-pro',
    usage: { input_tokens: 2400, cache_read_tokens: 600, output_tokens: 400 },
    tool_calls: [],
  }) + '\n', 'utf8');
  const thirdCtx = await readAntigravityContext([agyRoot]);
  assert.equal(thirdCtx?.conversations[0].usedTokens, 3000);
  assert.equal(contextOpens, opensAfterFirstCtx + 1, 'appended transcript must trigger a fresh read');

  // Subagent reader and subagent label lookup share sharedActivityCache.
  parentOpens = 0;
  const reader = new AntigravitySubagentReader(() => [agyRoot]);
  const rows = await reader.read();
  assert.ok(rows.some(row => row.sessionId === childId));
  const opensAfterReader = parentOpens;
  assert.ok(opensAfterReader >= 1);

  const labels = await readAntigravitySubagentLabels(new Set([childId]), [agyRoot]);
  assert.equal(labels.get(childId), 'Code Reviewer');
  assert.equal(parentOpens, opensAfterReader, 'label lookup should reuse sharedActivityCache entry');
});

test('Wave 6 P3: AnalyticsWorkerClient pools one idle worker across changed scans and terminates on dispose/abort', async t => {
  const { home } = await temporaryHomes(t);
  const root = join(home, 'claude-projects');
  await fs.mkdir(root, { recursive: true });
  const relativePath = 'session-pooled.jsonl';
  const fullPath = join(root, relativePath);
  const line = (id, input) => JSON.stringify({
    type: 'assistant',
    timestamp: '2026-03-08T10:00:00.000Z',
    sessionId: 'sess-pooled',
    requestId: `req-${id}`,
    message: { id: `msg-${id}`, model: 'claude-sonnet-4-6', usage: { input_tokens: input, output_tokens: 10 } },
  }) + '\n';
  await fs.writeFile(fullPath, line(1, 50), 'utf8');

  const handle = 'b'.repeat(64);
  const identityNamespace = 'c'.repeat(64);
  const client = new AnalyticsWorkerClient();
  t.after(() => client.dispose());

  const first = await client.scan({
    root,
    files: [{ handle, relativePath }],
    previous: {},
    claude: { identityNamespace },
  });
  assert.equal(client.workerSpawns, 1);
  assert.equal(first.files[handle].claude.records.length, 1);

  // Append a second line so warm unchanged fast-path cannot short-circuit; pooled worker must be reused.
  await fs.appendFile(fullPath, line(2, 75), 'utf8');
  const second = await client.scan({
    root,
    files: [{ handle, relativePath }],
    previous: { [handle]: first.files[handle].cursor },
    claude: { identityNamespace },
  });
  assert.equal(client.workerSpawns, 1, 'second changed scan must reuse the pooled idle worker');
  assert.equal(second.files[handle].claude.records.length, 1);

  // Already-aborted signal must fail immediately without spawning another worker.
  const controller = new AbortController();
  controller.abort(new Error('cancelled-by-test'));
  await assert.rejects(() => client.scan({
    root,
    files: [{ handle, relativePath }],
    previous: {},
    claude: { identityNamespace },
  }, controller.signal), /cancelled-by-test/);
  assert.equal(client.workerSpawns, 1);

  // Dispose evicts the idle worker; a subsequent scan spawns a fresh worker.
  client.dispose();
  await fs.appendFile(fullPath, line(3, 90), 'utf8');
  const third = await client.scan({
    root,
    files: [{ handle, relativePath }],
    previous: { [handle]: second.files[handle].cursor },
    claude: { identityNamespace },
  });
  assert.equal(client.workerSpawns, 2, 'scan after dispose should spawn a fresh worker');
  assert.equal(third.files[handle].claude.records.length, 1);
});

test('Wave 6 P4: mapConcurrent bounds concurrency and preserves input order', async () => {
  const delays = [45, 5, 30, 10, 20, 1];
  let active = 0;
  let maxActive = 0;
  const result = await mapConcurrent(delays, 3, async (delay, index) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, delay));
    active--;
    return `${index}:${delay}`;
  });
  assert.ok(maxActive <= 3 && maxActive >= 2, `expected bounded concurrency <= 3, saw ${maxActive}`);
  assert.deepEqual(result, ['0:45', '1:5', '2:30', '3:10', '4:20', '5:1']);
  assert.deepEqual(await mapConcurrent([], 3, async () => 1), []);
});

test('Wave 6 P5: CodexSubagentReader fast-tick refreshes tracked rollouts and detects appends without re-walking older folders', async t => {
  const { home } = await temporaryHomes(t);
  const sessionsDir = join(home, 'codex', 'sessions');
  const oldDay = join(sessionsDir, '2026', '01', '10');
  const newDay = join(sessionsDir, '2026', '03', '08');
  await fs.mkdir(oldDay, { recursive: true });
  await fs.mkdir(newDay, { recursive: true });

  const now = Date.now();
  const startedAt = new Date(now - 5_000).toISOString();
  const parentId = 'parent-session-1';
  const childId = 'child-subagent-1';
  const parentFile = join(newDay, `rollout-2026-03-08T10-00-00-${parentId}.jsonl`);
  const childFile = join(newDay, `rollout-2026-03-08T10-00-01-${childId}.jsonl`);
  const oldArchiveFile = join(oldDay, 'rollout-2026-01-10T09-00-00-old-1.jsonl');

  await fs.writeFile(oldArchiveFile, JSON.stringify({
    type: 'session_meta', timestamp: startedAt, payload: { id: 'old-1', timestamp: startedAt },
  }) + '\n', 'utf8');
  await fs.writeFile(parentFile, JSON.stringify({
    type: 'session_meta', timestamp: startedAt, payload: { id: parentId, timestamp: startedAt },
  }) + '\n', 'utf8');
  await fs.writeFile(childFile, JSON.stringify({
    type: 'session_meta',
    timestamp: startedAt,
    payload: { id: childId, timestamp: startedAt, source: { subagent: { thread_spawn: { parent_thread_id: parentId } } } },
  }) + '\n', 'utf8');

  let fakeNow = now;
  const reader = new CodexSubagentReader(sessionsDir, () => fakeNow);

  const first = await reader.read();
  assert.equal(first.find(row => row.sessionId === childId)?.status, 'active');
  assert.equal(first.find(row => row.sessionId === parentId)?.sessionId, parentId);

  // Append completion to the tracked child rollout and advance clock by 2s (within 30s fast-tick window).
  let oldDayReads = 0;
  const origReaddir = fs.readdir;
  t.mock.method(fs, 'readdir', async (target, ...rest) => {
    if (String(target) === oldDay) oldDayReads++;
    return origReaddir.call(fs, target, ...rest);
  });

  fakeNow += 2_000;
  await fs.appendFile(childFile, JSON.stringify({
    type: 'event_msg', timestamp: new Date(fakeNow).toISOString(), payload: { type: 'task_complete' },
  }) + '\n', 'utf8');

  const second = await reader.read();
  assert.equal(second.find(row => row.sessionId === childId)?.status, 'finished');
  assert.equal(oldDayReads, 0, 'fast tick must not re-walk older dated folders');
});

test('Wave 6 P6: structural polling comparators detect single-field mutations and match equal clones', () => {
  const row = {
    provider: 'codex',
    sessionId: 'sess-1',
    startedAt: '2026-03-08T10:00:00.000Z',
    turnStartedAt: '2026-03-08T10:00:00.000Z',
    status: 'active',
    source: 'rollout',
    last: { kind: 'agent.active', sourceEvent: 'TurnStarted', occurredAt: '2026-03-08T10:01:00.000Z' },
    trail: [{ kind: 'session.started', sourceEvent: 'SessionStart', occurredAt: '2026-03-08T10:00:00.000Z' }],
    progress: { step: 2, total: 5 },
    dismissibleAt: 1000,
    contextUsedTokens: 1200,
    contextWindowTokens: 200000,
  };
  assert.equal(sameLiveRows([row], [structuredClone(row)]), true);
  assert.equal(sameLiveRows([row], [{ ...structuredClone(row), contextUsedTokens: 1201 }]), false);
  assert.equal(sameLiveRows([row], [{ ...structuredClone(row), progress: { step: 3, total: 5 } }]), false);
  assert.equal(sameLiveRows([row], [{ ...structuredClone(row), trail: [] }]), false);
  assert.equal(sameLiveRows([row], []), false);

  const session = {
    provider: 'claude',
    sessionId: 's-2',
    startedAt: '2026-03-08T10:00:00.000Z',
    turnStartedAt: '2026-03-08T10:00:00.000Z',
    status: 'active',
    source: 'hooks',
    last: { kind: 'agent.active', sourceEvent: 'PreInvocation', occurredAt: '2026-03-08T10:00:05.000Z' },
  };
  assert.equal(sameLiveSessions([session], [structuredClone(session)]), true);
  assert.equal(sameLiveSessions([session], [{ ...structuredClone(session), status: 'finished' }]), false);

  const health = {
    type: 'relay:healthUpdate',
    adapters: [{ route: 'codex', provider: 'codex', state: 'ready', supportsWrite: true, remainingPercent: 80 }],
    advisories: [{ provider: 'codex', accountLabel: 'Work', windowLabel: 'Weekly', usedPercent: 88, level: 'warn' }],
  };
  assert.equal(sameRelayHealthUpdate(health, structuredClone(health)), true);
  assert.equal(sameRelayHealthUpdate(health, {
    ...structuredClone(health),
    adapters: [{ route: 'codex', provider: 'codex', state: 'unavailable', supportsWrite: false }],
  }), false);
  assert.equal(sameRelayHealthUpdate(health, {
    ...structuredClone(health),
    advisories: [{ provider: 'codex', accountLabel: 'Work', windowLabel: 'Weekly', usedPercent: 89, level: 'warn' }],
  }), false);

  const jobs = {
    type: 'relay:update',
    status: 'available',
    jobs: [{
      jobId: '0123456789abcdef',
      provider: 'codex',
      status: 'running',
      startedAt: '2026-03-08T10:00:00.000Z',
      quiescence: { state: 'active' },
      requestedOverrides: { model: 'gpt-5.4' },
      canCancel: true,
      cancelId: 'cancel-1',
      recoverId: 'recover-1',
      reviewId: 'review-1',
      logsId: 'logs-1',
      logSizes: [{ stream: 'stdout', bytes: 512 }],
    }],
  };
  assert.equal(sameRelayJobsUpdate(jobs, structuredClone(jobs)), true);
  assert.equal(sameRelayJobsUpdate(jobs, { ...structuredClone(jobs), status: 'unavailable' }), false);
  assert.equal(sameRelayJobsUpdate(jobs, {
    ...structuredClone(jobs),
    jobs: [{ ...structuredClone(jobs.jobs[0]), cancelId: 'cancel-2' }],
  }), false);
  assert.equal(sameRelayJobsUpdate(jobs, {
    ...structuredClone(jobs),
    jobs: [{ ...structuredClone(jobs.jobs[0]), recoverId: 'recover-2' }],
  }), false);
  assert.equal(sameRelayJobsUpdate(jobs, {
    ...structuredClone(jobs),
    jobs: [{ ...structuredClone(jobs.jobs[0]), reviewId: 'review-2' }],
  }), false);
  assert.equal(sameRelayJobsUpdate(jobs, {
    ...structuredClone(jobs),
    jobs: [{ ...structuredClone(jobs.jobs[0]), logsId: 'logs-2' }],
  }), false);
  assert.equal(sameRelayJobsUpdate(jobs, {
    ...structuredClone(jobs),
    jobs: [{ ...structuredClone(jobs.jobs[0]), logSizes: [{ stream: 'stdout', bytes: 1024 }] }],
  }), false);
  assert.equal(sameRelayJobsUpdate(jobs, {
    ...structuredClone(jobs),
    jobs: [{ ...structuredClone(jobs.jobs[0]), quiescence: { state: 'verified_stopped', scope: 'job_object' } }],
  }), false);
  assert.equal(sameRelayJobsUpdate(jobs, {
    ...structuredClone(jobs),
    jobs: [{ ...structuredClone(jobs.jobs[0]), requestedOverrides: { model: 'gpt-5.4-mini' } }],
  }), false);
});

test('Wave 6 P7: QuotaCollector lazily caches QuotaObservations and Claude single-pass pricing matches bucket totals', async t => {
  class StubQuotaCollector extends QuotaCollector {
    provider = 'codex';
    async collect() { return { provider: 'codex', status: 'no-data' }; }
    peekObservations() { return this.observations; }
  }
  const collector = new StubQuotaCollector();
  assert.equal(collector.peekObservations(), collector.peekObservations(), 'observations getter must cache the instance');

  const { home } = await temporaryHomes(t);
  const claudeDir = join(home, 'claude', 'projects', 'proj-a');
  await fs.mkdir(claudeDir, { recursive: true });
  await fs.writeFile(join(claudeDir, 'session-1.jsonl'), [
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-03-08T10:15:00.000Z',
      sessionId: 'sess-priced',
      requestId: 'req-1',
      message: {
        id: 'msg-1',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 500_000 },
      },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-03-08T10:20:00.000Z',
      sessionId: 'sess-priced',
      requestId: 'req-2',
      message: {
        id: 'msg-2',
        model: 'custom-unpriced-model-xyz',
        usage: { input_tokens: 1000, output_tokens: 500 },
      },
    }),
  ].join('\n') + '\n', 'utf8');

  const claude = new ClaudeAnalyticsCollector({
    homes: () => [join(home, 'claude')],
    state: new AnalyticsStateStore(home),
    store: new AnalyticsIndexStore(home),
    clock: () => Date.parse('2026-03-08T12:00:00.000Z'),
  });
  t.after(() => claude.dispose());
  const snapshot = await claude.refresh({
    signal: new AbortController().signal,
    reportProgress: () => undefined,
  });
  const hourBucket = snapshot.buckets?.['2026-03-08T10'];
  assert.ok(hourBucket);
  assert.equal(hourBucket.totalTokens, 1_601_500);
  assert.equal(hourBucket.pricedTokens, 1_600_000);
  assert.ok(hourBucket.costUsd > 0);
  assert.equal(snapshot.apiEquivalentCost?.usd, hourBucket.costUsd);
  assert.equal(snapshot.apiEquivalentCost?.pricedTokens, 1_600_000);
  assert.equal(snapshot.apiEquivalentCost?.totalTokens, 1_601_500);
});

test('Wave 6 O1: AnalyticsPanel.close() closes webview without disposing ownedMaintenance while dispose() disposes both', async t => {
  const { home } = await temporaryHomes(t);
  let createdPanels = 0;
  const created = [];
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 },
    window: {
      createWebviewPanel: () => {
        createdPanels++;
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
        created.push(panel);
        return panel;
      },
    },
  });

  const analytics = new AnalyticsPanel('extension', () => true, {
    home,
    createReader: () => ({ dispose() {} }),
  });
  t.after(() => analytics.dispose());

  analytics.open();
  assert.equal(createdPanels, 1);
  analytics.close();
  assert.equal(created[0].disposed, true);

  // Reopening after close() must succeed cleanly because ownedMaintenance was NOT disposed.
  analytics.open();
  assert.equal(createdPanels, 2);
  assert.equal(created[1].disposed, false);

  analytics.dispose();
  assert.equal(created[1].disposed, true);
});

test('Wave 6 O2 & O5: index-schema provider codecs reject foreign fields; AnalyticsViewStore, AnalyticsViewRegistry, and AnalyticsExplorer compose cleanly', async t => {
  const homeHash = '1'.repeat(64);
  const fileKey = '2'.repeat(64);
  const baseCheckpoint = {
    dev: 1,
    ino: 2,
    size: 100,
    mtimeMs: 1700000000000,
    byteOffset: 100,
    bucketGranularity: 'utc-hour',
    buckets: {},
  };
  const makeIndex = (provider, fileExtra = {}) => ({
    schemaVersion: 1,
    provider,
    homeHash,
    updatedAt: '2026-03-08T10:00:00.000Z',
    files: { [fileKey]: { ...baseCheckpoint, ...fileExtra } },
  });

  // Valid provider-specific fields pass.
  assert.equal(isAnalyticsIndex(makeIndex('codex', { archived: true }), { provider: 'codex', homeHash }), true);
  assert.equal(isAnalyticsIndex(makeIndex('claude', { claudeAttribution: true }), { provider: 'claude', homeHash }), true);
  assert.equal(isAnalyticsIndex(makeIndex('antigravity', { antigravity: { session: '3'.repeat(64), steps: [] } }),
    { provider: 'antigravity', homeHash }), true);

  // Foreign provider fields are rejected by per-provider codecs.
  assert.equal(isAnalyticsIndex(makeIndex('codex', { claudeAttribution: true }), { provider: 'codex', homeHash }), false);
  assert.equal(isAnalyticsIndex(makeIndex('codex', { antigravity: { session: '3'.repeat(64), steps: [] } }),
    { provider: 'codex', homeHash }), false);
  assert.equal(isAnalyticsIndex(makeIndex('claude', { archived: true }), { provider: 'claude', homeHash }), false);
  assert.equal(isAnalyticsIndex(makeIndex('antigravity', { claudeUsage: [] }), { provider: 'antigravity', homeHash }), false);

  // AnalyticsExplorer imports cleanly without acquireVsCodeApi, owns CompareView via AnalyticsViewRegistry, and disposes cleanly.
  const { analyticsHtml } = require('../dist/extension/analytics-html');
  const html = analyticsHtml('https://fixture.invalid', 'analytics.js', 'analytics.css');
  const { window, document } = await loadWebviewModules(t, html);
  const bundleDir = await tempDirectory(t, 'AgentDeck Wave6 Explorer ');
  await fs.writeFile(join(bundleDir, 'package.json'), '{"type":"module"}');
  const bundleMod = async rel => {
    const out = join(bundleDir, rel.replace(/[\\/]/g, '_').replace(/\.ts$/, '.mjs'));
    buildSync({
      absWorkingDir: join(__dirname, '..'),
      entryPoints: [rel],
      outfile: out,
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      tsconfig: 'tsconfig.webview.json',
    });
    return import(pathToFileURL(out).href);
  };

  // Importing the analytics entrypoint without acquireVsCodeApi must not throw or auto-boot.
  await bundleMod('src/webview/analytics/analytics.ts');
  const explorerMod = await bundleMod('src/webview/analytics/explorer.ts');
  const registryMod = await bundleMod('src/webview/analytics/usage-views.ts');
  const storeMod = await bundleMod('src/webview/analytics/view-store.js'.replace(/\.js$/, '.ts'));
  assert.equal(typeof explorerMod.AnalyticsExplorer, 'function');

  // Verify AnalyticsViewRegistry owns compare and shares AnalyticsViewStore across views.
  const store = new storeMod.AnalyticsViewStore();
  const registry = new registryMod.AnalyticsViewRegistry({
    store,
    sendSessionAction: () => undefined,
    setProjectGrouping: () => undefined,
    sendSettingsAction: () => undefined,
  });
  assert.ok(registry.compare);
  store.setInventory([{ category: 'indexes', provider: 'codex', count: 1, bytes: 2048, network: 'none' }]);
  store.setExportPreview({ previewId: 'prev-1', format: 'markdown', content: '# OK', dataRevision: 1, pricingRevision: 1 });
  registry.reset();
  assert.equal(store.exportPreview, undefined, 'reset() clears provider-scoped previews in shared store');
  assert.equal(store.inventory?.length, 1, 'reset() preserves provider-independent inventory');

  const posted = [];
  const explorer = new explorerMod.AnalyticsExplorer({
    postMessage: message => posted.push(message),
    setState: () => undefined,
  });
  assert.deepEqual(posted, [{ type: 'analytics:ready' }]);
  window.dispatchEvent(new window.MessageEvent('message', {
    data: { type: 'analytics:feedback', message: 'Before dispose' },
  }));
  assert.equal(document.getElementById('status').textContent, 'Before dispose');

  explorer.dispose();
  window.dispatchEvent(new window.MessageEvent('message', {
    data: { type: 'analytics:feedback', message: 'After dispose' },
  }));
  assert.equal(document.getElementById('status').textContent, 'Before dispose', 'disposed explorer must ignore further messages');
});

test('Wave 6 O3: LiveSessionsView, AlertHistoryView, and ActivityViewController compose cleanly and dispose clears interval', async t => {
  const { Dashboard } = loadExtensionModule(t, 'dashboard');
  const dashboard = new Dashboard('https://fixture.invalid/extension', () => [], {
    chatTitles: { enabled: true, maskEmails: true },
  });
  t.after(() => dashboard.dispose());
  const { view } = webviewFixture();
  dashboard.resolveWebviewView(view);

  const { window, document, importModule } = await loadWebviewModules(t, view.webview.html);
  const cleared = [];
  const origClearInterval = window.clearInterval.bind(window);
  window.clearInterval = id => {
    cleared.push(id);
    origClearInterval(id);
  };

  const { ActivityViewController, AlertHistoryView, LiveSessionsView } = await importModule('webview/activity.js');
  const { DashboardState } = await importModule('webview/state.js');
  const state = new DashboardState({ getState: () => undefined, setState: () => undefined }, () => undefined);
  const controller = new ActivityViewController(() => undefined, state, () => undefined);
  assert.ok(controller.live instanceof LiveSessionsView);
  assert.ok(controller.alerts instanceof AlertHistoryView);

  controller.handle({
    type: 'live:update',
    activeCount: 1,
    rows: [{
      provider: 'codex',
      sessionId: 'sess-live-1',
      startedAt: '2026-03-08T10:00:00.000Z',
      turnStartedAt: '2026-03-08T10:00:00.000Z',
      status: 'active',
      source: 'rollout',
      last: { kind: 'agent.active', sourceEvent: 'TurnStarted', occurredAt: '2026-03-08T10:00:05.000Z' },
      dismissibleAt: Infinity,
    }],
    tree: [{ key: 'codex:sess-live-1', children: [] }],
  });
  assert.equal(document.getElementById('live-count').textContent, '1');
  assert.match(document.getElementById('live-sessions').textContent, /sess-live-1/);

  controller.handle({
    type: 'alerts:update',
    snapshot: {
      settings: {
        desktopEnabled: true, muted: false, sound: false, suppressWhenEditorFocused: false,
        minimumDurationSeconds: 0,
        categories: { completion: true, input: true, failure: true, quotaReset: true, lowQuota: true, autoSwitch: true, relayJob: true },
      },
      history: [{
        id: 'alert-1',
        category: 'completion',
        delivery: 'sent',
        event: {
          provider: 'claude',
          sessionId: 'sess-1',
          kind: 'agent.finished',
          sourceEvent: 'Stop',
          occurredAt: '2026-03-08T10:01:00.000Z',
        },
      }],
    },
  });
  assert.match(document.getElementById('alert-history').textContent, /Claude Code/);

  controller.dispose();
  assert.equal(cleared.length, 1);
  controller.dispose();
  assert.equal(cleared.length, 1);
});

test('Wave 6 Q1: ignoreMissing and ignoreMissingOrTransient handle missing, transient, and fatal errors accurately', () => {
  assert.equal(ignoreMissing(Object.assign(new Error('missing'), { code: 'ENOENT' })), undefined);
  assert.equal(ignoreMissing(Object.assign(new Error('not dir'), { code: 'ENOTDIR' })), undefined);
  assert.throws(() => ignoreMissing(Object.assign(new Error('denied'), { code: 'EACCES' })), /denied/);
  assert.throws(() => ignoreMissing(Object.assign(new Error('perm'), { code: 'EPERM' })), /perm/);
  assert.throws(() => ignoreMissing(new Error('unexpected')), /unexpected/);

  assert.equal(ignoreMissingOrTransient(Object.assign(new Error('missing'), { code: 'ENOENT' })), undefined);
  assert.equal(ignoreMissingOrTransient(Object.assign(new Error('not dir'), { code: 'ENOTDIR' })), undefined);
  assert.equal(ignoreMissingOrTransient(Object.assign(new Error('busy'), { code: 'EBUSY' })), undefined);
  assert.equal(ignoreMissingOrTransient(Object.assign(new Error('perm'), { code: 'EPERM' })), undefined);
  assert.equal(ignoreMissingOrTransient(Object.assign(new Error('denied'), { code: 'EACCES' })), undefined);
  assert.throws(() => ignoreMissingOrTransient(Object.assign(new Error('io'), { code: 'EIO' })), /io/);
  assert.throws(() => ignoreMissingOrTransient(new Error('unexpected')), /unexpected/);
});
