const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { Worker } = require('node:worker_threads');
const { buildSync } = require('esbuild');
const { JSDOM } = require('jsdom');
const { emptyUsageBucket } = require('../dist/shared/analytics-buckets');
const { sanitizeProjectSegment } = require('../dist/shared/analytics-portable');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences');
const { AnalyticsTimeline } = require('../dist/shared/analytics-timeline');
const { formatBytes } = require('../dist/shared/format');
const { AntigravityAccountVault } = require('../dist/runtime/accounts/antigravity');
const { CodexAnalyticsCollector } = require('../dist/runtime/analytics/codex');
const { AnalyticsIndexStore } = require('../dist/runtime/analytics/index-store');
const { LiteLlmPricingCache } = require('../dist/runtime/analytics/pricing-cache');
const { PricingCatalog } = require('../dist/runtime/analytics/pricing');
const { PricingOverrides } = require('../dist/runtime/analytics/pricing-rates');
const { resolveScanSourcePath, validateScanRequest } = require('../dist/runtime/analytics/scan-validation');
const { AnalyticsStateStore } = require('../dist/runtime/analytics/state');
const { AnalyticsWorkerClient } = require('../dist/runtime/analytics/worker-client');
const { mapConcurrent } = require('../dist/runtime/concurrency');
const { clearWorkspaceLabelCache, workspaceLabel } = require('../dist/runtime/project-label');
const { readStoredSessions, storeSessionEvent } = require('../dist/runtime/session-store');
const { SessionTitleReader } = require('../dist/runtime/session-titles');
const { listAntigravityTranscripts } = require('../dist/runtime/sources/antigravity-transcripts');
const { CodexSubagentReader } = require('../dist/runtime/sources/codex-source');
const { FleetJobReader } = require('../dist/runtime/sources/fleet');
const { AnalyticsEvidenceLoader } = require('../dist/extension/analytics-evidence-loader');
const { AnalyticsRefreshController } = require('../dist/extension/analytics-refresh-controller');
const { tempDirectory } = require('./helpers/fixture.cjs');
const { temporaryHomes } = require('./helpers/hooks.cjs');

async function loadWebviewModules(t, html = '<!doctype html><html><body></body></html>') {
  const { window } = new JSDOM(html, { pretendToBeVisual: true });
  const { document } = window;
  const globals = { window, document };
  for (const name of [
    'Element', 'HTMLElement', 'HTMLButtonElement', 'HTMLDetailsElement', 'HTMLFieldSetElement',
    'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement',
    'HTMLTimeElement', 'MessageEvent', 'Option', 'Text', 'performance', 'Event',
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
  const directory = await tempDirectory(t, 'AgentDeck Wave9 DOM ');
  await fs.writeFile(join(directory, 'package.json'), '{"type":"module"}');
  return {
    window,
    document,
    importModule: async rel => {
      const entry = join('src', rel.replace(/\.js$/, '.ts'));
      const out = join(directory, rel.replace(/[\\/]/g, '_').replace(/\.(?:js|ts)$/, '.mjs'));
      buildSync({
        absWorkingDir: join(__dirname, '..'),
        entryPoints: [entry],
        outfile: out,
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        tsconfig: 'tsconfig.webview.json',
      });
      return import(pathToFileURL(out).href);
    },
  };
}

test('Wave 9 P1: workspaceLabel TTL cache avoids repeated sync stats and FleetJobReader caches terminal jobs', async t => {
  const dir = await tempDirectory(t, 'AgentDeck Wave9 P1 ');
  const repoDir = join(dir, 'demo-repo');
  await fs.mkdir(repoDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  clearWorkspaceLabelCache();

  const origLstatSync = fsSync.lstatSync;
  let lstatCalls = 0;
  fsSync.lstatSync = (...args) => {
    lstatCalls++;
    return origLstatSync(...args);
  };
  t.after(() => {
    fsSync.lstatSync = origLstatSync;
    clearWorkspaceLabelCache();
  });

  const first = workspaceLabel(repoDir);
  assert.equal(first, 'demo-repo');
  assert.ok(lstatCalls > 0, 'cold workspaceLabel lookup should lstat .git');

  const afterCold = lstatCalls;
  const second = workspaceLabel(repoDir);
  assert.equal(second, 'demo-repo');
  assert.equal(lstatCalls, afterCold, 'cached workspaceLabel lookup must perform 0 sync lstat calls');

  clearWorkspaceLabelCache();
  workspaceLabel(repoDir);
  assert.ok(lstatCalls > afterCold, 'clearWorkspaceLabelCache must invalidate cached entry');

  // FleetJobReader terminal job cache (legacy + durable)
  const fleetHome = join(dir, 'fleet-home');
  const jobsDir = join(fleetHome, 'jobs');
  await fs.mkdir(jobsDir, { recursive: true });
  const now = Date.now();
  await fs.writeFile(join(jobsDir, 'legacy-done-1.json'), JSON.stringify({
    id: 'legacy-done-1',
    agent: 'codex',
    state: 'done',
    started: Math.floor((now - 60_000) / 1000),
    beat: Math.floor((now - 30_000) / 1000),
    cwd: repoDir,
  }), 'utf8');

  const reader = new FleetJobReader(fleetHome, () => now);
  const rows1 = await reader.read();
  assert.equal(rows1.length, 1);
  assert.equal(rows1[0].status, 'finished');
  assert.equal(rows1[0].projectLabel, 'demo-repo');

  const origOpen = fs.open;
  let jobFileOpens = 0;
  fs.open = (...args) => {
    if (String(args[0]).endsWith('legacy-done-1.json')) jobFileOpens++;
    return origOpen(...args);
  };
  t.after(() => { fs.open = origOpen; });

  const rows2 = await reader.read();
  assert.equal(rows2.length, 1);
  assert.equal(rows2[0].sessionId, rows1[0].sessionId);
  assert.equal(jobFileOpens, 0, 'warm FleetJobReader poll must serve unchanged terminal job from cache without opening the file');
});

test('Wave 9 P2: listAntigravityTranscripts defers realpath() past cutoff/limit and uses active-set fast path', async t => {
  const { home } = await temporaryHomes(t);
  const agyRoot = join(home, 'antigravity-p2');
  const now = 1_775_000_000_000;
  const cutoff = now - 3_600_000;

  // Create 8 transcripts: 5 older than cutoff, 3 newer than cutoff
  for (let i = 0; i < 8; i++) {
    const id = `session-${String(i).padStart(3, '0')}`;
    const logsDir = join(agyRoot, 'brain', id, '.system_generated', 'logs');
    await fs.mkdir(logsDir, { recursive: true });
    const file = join(logsDir, 'transcript.jsonl');
    await fs.writeFile(file, '{"type":"USER_INPUT"}\n', 'utf8');
    const mtimeSec = (i < 5 ? cutoff - (5 - i) * 60_000 : now - (7 - i) * 1000) / 1000;
    await fs.utimes(file, mtimeSec, mtimeSec);
  }

  const origRealpath = fs.realpath;
  let realpathCalls = 0;
  fs.realpath = (...args) => {
    realpathCalls++;
    return origRealpath(...args);
  };
  t.after(() => { fs.realpath = origRealpath; });

  const files = await listAntigravityTranscripts([agyRoot], undefined, undefined, {
    cutoff,
    limit: 2,
    clock: () => now,
  });
  assert.equal(files.length, 2);
  assert.deepEqual(files.map(f => f.sessionId), ['session-007', 'session-006']);
  // 1 realpath for root + 2 realpath calls for the top 2 surviving candidates (NOT all 8!)
  assert.equal(realpathCalls, 3, 'deferred realpath must only verify candidates surviving cutoff and limit');
});

test('Wave 9 P2 regression: brainSweepCache retains newly created and 0-byte conversations across bounded polls', async t => {
  const { home } = await temporaryHomes(t);
  const agyRoot = join(home, 'antigravity-p2-pending');
  const brain = join(agyRoot, 'brain');
  let now = 1_775_100_000_000;
  const cutoff = now - 3_600_000;

  // Seed one existing conversation and run Poll 1
  const existingLogs = join(brain, 'session-existing', '.system_generated', 'logs');
  await fs.mkdir(existingLogs, { recursive: true });
  const existingFile = join(existingLogs, 'transcript.jsonl');
  await fs.writeFile(existingFile, '{"type":"USER_INPUT"}\n', 'utf8');
  await fs.utimes(existingFile, (now - 5_000) / 1000, (now - 5_000) / 1000);
  await fs.utimes(brain, (now - 5_000) / 1000, (now - 5_000) / 1000);

  const poll1 = await listAntigravityTranscripts([agyRoot], undefined, undefined, {
    cutoff,
    limit: 10,
    clock: () => now,
  });
  assert.deepEqual(poll1.map(f => f.sessionId), ['session-existing']);

  // Create a brand-new conversation directory BEFORE its transcript.jsonl exists
  now += 1_000;
  const newDir = join(brain, 'session-brand-new');
  await fs.mkdir(newDir, { recursive: true });
  await fs.utimes(brain, now / 1000, now / 1000);

  // Poll 2 sweeps because brain mtime changed, while session-brand-new has no transcript yet
  const poll2 = await listAntigravityTranscripts([agyRoot], undefined, undefined, {
    cutoff,
    limit: 10,
    clock: () => now,
  });
  assert.deepEqual(poll2.map(f => f.sessionId), ['session-existing']);

  // Now write transcript.jsonl 3 levels deeper (brain mtime stays unchanged)
  now += 1_000;
  const newLogs = join(newDir, '.system_generated', 'logs');
  await fs.mkdir(newLogs, { recursive: true });
  const newFile = join(newLogs, 'transcript.jsonl');
  await fs.writeFile(newFile, '{"type":"USER_INPUT"}\n', 'utf8');
  await fs.utimes(newFile, now / 1000, now / 1000);

  // Poll 3 runs 1s later (active-set fast path, well before the 30s full sweep interval)
  const poll3 = await listAntigravityTranscripts([agyRoot], undefined, undefined, {
    cutoff,
    limit: 10,
    clock: () => now,
  });
  assert.deepEqual(
    poll3.map(f => f.sessionId),
    ['session-brand-new', 'session-existing'],
    'brand-new conversation must be discovered immediately on the next bounded poll without waiting 30s',
  );

  // Cold start: fresh empty directory and 0-byte transcript stay pending, while ancient empty directories stay excluded
  const coldRoot = join(home, 'antigravity-p2-cold');
  const coldBrain = join(coldRoot, 'brain');
  const coldNow = 1_775_200_000_000;
  const zeroLogs = join(coldBrain, 'session-zero', '.system_generated', 'logs');
  await fs.mkdir(zeroLogs, { recursive: true });
  const zeroFile = join(zeroLogs, 'transcript.jsonl');
  await fs.writeFile(zeroFile, '', 'utf8');
  await fs.utimes(zeroFile, coldNow / 1000, coldNow / 1000);

  const freshDir = join(coldBrain, 'session-fresh-empty');
  await fs.mkdir(freshDir, { recursive: true });
  await fs.utimes(freshDir, coldNow / 1000, coldNow / 1000);

  const ancientDir = join(coldBrain, 'session-ancient-empty');
  await fs.mkdir(ancientDir, { recursive: true });
  await fs.utimes(ancientDir, (coldNow - 600_000) / 1000, (coldNow - 600_000) / 1000);
  await fs.utimes(coldBrain, coldNow / 1000, coldNow / 1000);

  const cold1 = await listAntigravityTranscripts([coldRoot], undefined, undefined, {
    cutoff: coldNow - 3_600_000,
    limit: 10,
    clock: () => coldNow,
  });
  assert.deepEqual(cold1, []);

  // Populate transcripts in all three without changing coldBrain mtime
  const populatedAt = coldNow + 1_000;
  await fs.writeFile(zeroFile, '{"type":"USER_INPUT"}\n', 'utf8');
  await fs.utimes(zeroFile, populatedAt / 1000, populatedAt / 1000);
  const freshLogs = join(freshDir, '.system_generated', 'logs');
  await fs.mkdir(freshLogs, { recursive: true });
  const freshFile = join(freshLogs, 'transcript.jsonl');
  await fs.writeFile(freshFile, '{"type":"USER_INPUT"}\n', 'utf8');
  await fs.utimes(freshFile, (populatedAt - 100) / 1000, (populatedAt - 100) / 1000);
  const ancientLogs = join(ancientDir, '.system_generated', 'logs');
  await fs.mkdir(ancientLogs, { recursive: true });
  const ancientFile = join(ancientLogs, 'transcript.jsonl');
  await fs.writeFile(ancientFile, '{"type":"USER_INPUT"}\n', 'utf8');
  await fs.utimes(ancientFile, populatedAt / 1000, populatedAt / 1000);

  const cold2 = await listAntigravityTranscripts([coldRoot], undefined, undefined, {
    cutoff: coldNow - 3_600_000,
    limit: 10,
    clock: () => populatedAt,
  });
  assert.deepEqual(
    cold2.map(f => f.sessionId).sort(),
    ['session-fresh-empty', 'session-zero'],
    'cold sweep must retain recent empty dirs and 0-byte transcripts while excluding ancient empty dirs',
  );
});

test('Wave 9 P3: readStoredSessions uses FileReadCache for unchanged session files and invalidates on write', async t => {
  const { home } = await temporaryHomes(t);
  const nowIso = new Date().toISOString();
  await storeSessionEvent({
    provider: 'codex',
    source: 'hook',
    sessionId: 'sess-cache-1',
    kind: 'agent.active',
    sourceEvent: 'PreInvocation',
    occurredAt: nowIso,
  }, home);
  await storeSessionEvent({
    provider: 'claude',
    source: 'hook',
    sessionId: 'sess-cache-2',
    kind: 'agent.active',
    sourceEvent: 'PreInvocation',
    occurredAt: nowIso,
  }, home);

  const first = await readStoredSessions(home);
  assert.equal(first.events.length, 2);

  const origOpen = fs.open;
  let openCalls = 0;
  fs.open = (...args) => {
    if (String(args[0]).includes('sessions')) openCalls++;
    return origOpen(...args);
  };
  t.after(() => { fs.open = origOpen; });

  const second = await readStoredSessions(home);
  assert.equal(second.events.length, 2);
  assert.equal(openCalls, 0, 'unchanged session files must be served from FileReadCache with 0 open() calls');

  // Update one session file; only the modified file should be re-opened on the next read
  fs.open = origOpen;
  await storeSessionEvent({
    provider: 'codex',
    source: 'hook',
    sessionId: 'sess-cache-1',
    kind: 'agent.finished',
    sourceEvent: 'Stop',
    occurredAt: new Date(Date.now() + 1000).toISOString(),
  }, home);

  openCalls = 0;
  fs.open = (...args) => {
    if (String(args[0]).includes('sessions')) openCalls++;
    return origOpen(...args);
  };
  const third = await readStoredSessions(home);
  assert.equal(third.events.length, 3);
  assert.equal(openCalls, 1, 'only the modified session file should be re-opened');
  const updated = third.events.find(row => row.sessionId === 'sess-cache-1' && row.kind === 'agent.finished');
  assert.ok(updated);
});

test('Wave 9 P4: AnalyticsWorkerClient dispatches only dirty files on partial warm scans and shares scan validation', async t => {
  const { home } = await temporaryHomes(t);
  const root = join(home, 'claude-partial');
  await fs.mkdir(root, { recursive: true });
  const files = [
    { handle: '1'.repeat(64), relativePath: 'a.jsonl' },
    { handle: '2'.repeat(64), relativePath: 'b.jsonl' },
    { handle: '3'.repeat(64), relativePath: 'c.jsonl' },
  ];
  const makeLine = (id, input) => JSON.stringify({
    type: 'assistant',
    timestamp: '2026-04-01T10:00:00.000Z',
    sessionId: `sess-${id}`,
    requestId: `req-${id}`,
    message: { id: `msg-${id}`, model: 'claude-sonnet-4-6', usage: { input_tokens: input, output_tokens: 10 } },
  }) + '\n';
  for (const [index, file] of files.entries()) {
    await fs.writeFile(join(root, file.relativePath), makeLine(`init-${index}`, 100 + index), 'utf8');
  }

  const identityNamespace = 'f'.repeat(64);
  const dispatched = [];
  const client = new AnalyticsWorkerClient(undefined, (workerEntry, request) => {
    dispatched.push(request);
    return new Worker(workerEntry, { workerData: request, env: {}, execArgv: [] });
  });

  // Cold scan dispatches all 3 files
  const cold = await client.scan({
    root,
    files,
    previous: {},
    claude: { identityNamespace },
  });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].files.length, 3);

  // Append only to b.jsonl while a.jsonl and c.jsonl remain unchanged
  await fs.appendFile(join(root, 'b.jsonl'), makeLine('delta-b', 250), 'utf8');
  const progressEvents = [];
  const partial = await client.scan(
    {
      root,
      files,
      previous: {
        [files[0].handle]: cold.files[files[0].handle].cursor,
        [files[1].handle]: cold.files[files[1].handle].cursor,
        [files[2].handle]: cold.files[files[2].handle].cursor,
      },
      claude: { identityNamespace },
    },
    undefined,
    progress => progressEvents.push(progress),
  );

  assert.equal(dispatched.length, 2);
  assert.deepEqual(dispatched[1].files.map(f => f.relativePath), ['b.jsonl'], 'worker must receive only the dirty file');
  assert.deepEqual(Object.keys(dispatched[1].previous), [files[1].handle], 'worker previous map must include only dirty handles');
  assert.deepEqual(Object.keys(partial.files).sort(), files.map(f => f.handle).sort(), 'merged result must include all 3 handles');
  assert.equal(partial.files[files[1].handle].claude.records.length, 1);
  assert.equal(partial.files[files[1].handle].claude.records[0].tokens[0], 250);
  assert.equal(partial.files[files[0].handle].claude.records.length, 0);
  assert.equal(partial.files[files[2].handle].claude.records.length, 0);
  assert.deepEqual(progressEvents.at(-1), {
    state: 'complete',
    filesCompleted: 3,
    filesTotal: 3,
    bytesRead: partial.bytesRead,
  });

  // Shared scan-validation rejects unsafe paths and malformed requests
  assert.equal(resolveScanSourcePath(root, '../escape.jsonl', false), undefined);
  assert.equal(resolveScanSourcePath(root, 'valid.jsonl.zst', false), undefined);
  assert.ok(resolveScanSourcePath(root, 'valid.jsonl.zst', true));
  assert.throws(() => validateScanRequest({ root: 'relative/path', files: [], previous: {} }), /Invalid analytics scan budget or root/);
  assert.throws(() => validateScanRequest({ root, files: [{ handle: 'not-hex', relativePath: 'a.jsonl' }], previous: {} }), /Invalid analytics source handle/);
});

test('Wave 9 P5: CodexAnalyticsCollector.project prices each checkpoint bucket once instead of four times', async t => {
  const { home } = await temporaryHomes(t);
  const state = new AnalyticsStateStore(home);
  const store = new AnalyticsIndexStore(home);
  const codexDir = join(home, 'codex-p5');
  const dayDir = join(codexDir, 'sessions', '2026', '04', '01');
  await fs.mkdir(dayDir, { recursive: true });
  const rolloutPath = join(dayDir, 'rollout-2026-04-01T10-00-00-sess-p5.jsonl');
  const lines = [
    JSON.stringify({
      timestamp: '2026-04-01T10:00:00.000Z',
      type: 'session_meta',
      payload: { id: 'sess-p5', timestamp: '2026-04-01T10:00:00.000Z', cwd: codexDir },
    }),
    JSON.stringify({
      timestamp: '2026-04-01T10:00:05.000Z',
      type: 'turn_context',
      payload: { turn_id: 'turn-1', model: 'gpt-5.3-codex' },
    }),
    JSON.stringify({
      timestamp: '2026-04-01T10:00:10.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        turn_id: 'turn-1',
        info: {
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 500, total_tokens: 1500 },
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 500, total_tokens: 1500 },
        },
      },
    }),
    JSON.stringify({
      timestamp: '2026-04-01T11:00:05.000Z',
      type: 'turn_context',
      payload: { turn_id: 'turn-2', model: 'gpt-5.3-codex' },
    }),
    JSON.stringify({
      timestamp: '2026-04-01T11:00:10.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        turn_id: 'turn-2',
        info: {
          last_token_usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 200, total_tokens: 2200 },
          total_token_usage: { input_tokens: 3000, cached_input_tokens: 0, output_tokens: 700, total_tokens: 3700 },
        },
      },
    }),
  ].join('\n') + '\n';
  await fs.writeFile(rolloutPath, lines, 'utf8');

  const builder = new CodexAnalyticsCollector({ home: codexDir, state, store });
  t.after(() => builder.dispose());
  await builder.refresh({ signal: new AbortController().signal, reportProgress: () => undefined });

  let resolveCalls = 0;
  const collector = new CodexAnalyticsCollector({
    home: codexDir,
    state,
    store,
    createPricing: overrides => {
      const inner = new PricingCatalog(new PricingOverrides(overrides), new LiteLlmPricingCache(home));
      return {
        load: () => inner.load(),
        resolve: (model, policy) => {
          resolveCalls++;
          return inner.resolve(model, policy);
        },
      };
    },
  });
  t.after(() => collector.dispose());

  const snapshot = await collector.cached(new AbortController().signal);
  assert.ok(snapshot);
  // 2 checkpoint buckets × 1 model = 2 pricing.resolve() calls total (previously 8+ calls across 4 passes)
  assert.equal(resolveCalls, 2, 'single-pass projection must resolve pricing once per checkpoint (bucket, model)');
  assert.ok(Math.abs(snapshot.apiEquivalentCost.usd - 0.01505) < 1e-12);
  assert.equal(snapshot.apiEquivalentCost.pricedTokens, 3700);
  assert.equal(snapshot.apiEquivalentCost.totalTokens, 3700);
  assert.equal(snapshot.apiEquivalentCost.pricingCoverage, 1);
  assert.equal(snapshot.sessionRows.length, 1);
  const row = snapshot.sessionRows[0];
  assert.ok(Math.abs(row.usage.costUsd - snapshot.apiEquivalentCost.usd) < 1e-12);
  assert.equal(row.usage.pricedTokens, 3700);
  assert.ok(Math.abs(row.usageByUtcBucket['2026-04-01T10'].costUsd - snapshot.buckets['2026-04-01T10'].costUsd) < 1e-12);
  assert.ok(Math.abs(row.usageByUtcBucket['2026-04-01T11'].costUsd - snapshot.buckets['2026-04-01T11'].costUsd) < 1e-12);
});

test('Wave 9 P6: AntigravityAccountVault.observe skips write.lock on unchanged polls and locks on change', async t => {
  const { home } = await temporaryHomes(t);
  const vault = new AntigravityAccountVault(home);
  const reading = { identity: 'acct-user-1', plan: 'pro' };

  const first = await vault.observe([reading], reading, 'Work');
  assert.equal(first.state.accounts.length, 1);
  assert.equal(first.state.accounts[0].label, 'Work');
  assert.equal(first.state.accounts[0].planTier, 'Pro');

  const origRename = fs.rename;
  let lockAcquisitions = 0;
  fs.rename = (...args) => {
    if (String(args[1]).endsWith('write.lock')) lockAcquisitions++;
    return origRename(...args);
  };
  t.after(() => { fs.rename = origRename; });

  const second = await vault.observe([reading], reading);
  assert.equal(lockAcquisitions, 0, 'unchanged observe() must not acquire write.lock');
  assert.equal(second.state.accounts[0].label, 'Work');
  assert.equal(second.state.activeAccountId, first.state.activeAccountId);
  assert.equal(second.ids.get('acct-user-1'), first.ids.get('acct-user-1'));

  const changed = await vault.observe([{ identity: 'acct-user-1', plan: 'ultra' }], { identity: 'acct-user-1', plan: 'ultra' });
  assert.ok(lockAcquisitions > 0, 'plan change must acquire write.lock and persist');
  assert.equal(changed.state.accounts[0].planTier, 'Ultra');

  // Transient FileReplacedError during unlocked fast-path read falls back to withWriteLock()
  lockAcquisitions = 0;
  const origLstat = fs.lstat;
  let injectedInodeMismatch = false;
  fs.lstat = async (...args) => {
    const info = await origLstat(...args);
    if (!injectedInodeMismatch && String(args[0]).endsWith('index.json')) {
      injectedInodeMismatch = true;
      return Object.assign(Object.create(Object.getPrototypeOf(info)), info, { ino: info.ino === 1 ? 2 : 1 });
    }
    return info;
  };
  t.after(() => { fs.lstat = origLstat; });
  const recoveredReplace = await vault.observe(
    [{ identity: 'acct-user-1', plan: 'ultra' }],
    { identity: 'acct-user-1', plan: 'ultra' },
  );
  fs.lstat = origLstat;
  assert.ok(injectedInodeMismatch, 'should have triggered FileReplacedError on unlocked read');
  assert.ok(lockAcquisitions > 0, 'FileReplacedError on fast-path read must fall back to withWriteLock()');
  assert.equal(recoveredReplace.state.accounts[0].planTier, 'Ultra');

  // Transient EBUSY during unlocked fast-path read also falls back to withWriteLock()
  lockAcquisitions = 0;
  const origOpen = fs.open;
  let injectedBusy = false;
  fs.open = async (...args) => {
    if (!injectedBusy && String(args[0]).endsWith('index.json')) {
      injectedBusy = true;
      const err = new Error('resource busy or locked');
      err.code = 'EBUSY';
      throw err;
    }
    return origOpen(...args);
  };
  t.after(() => { fs.open = origOpen; });
  const recoveredBusy = await vault.observe(
    [{ identity: 'acct-user-1', plan: 'ultra' }],
    { identity: 'acct-user-1', plan: 'ultra' },
  );
  fs.open = origOpen;
  assert.ok(injectedBusy, 'should have injected EBUSY on unlocked read');
  assert.ok(lockAcquisitions > 0, 'EBUSY on fast-path read must fall back to withWriteLock()');
  assert.equal(recoveredBusy.state.accounts[0].planTier, 'Ultra');

  // Non-transient validation errors (e.g., newer schemaVersion) must still propagate without locking
  lockAcquisitions = 0;
  const indexPath = join(home, 'accounts', 'antigravity', 'index.json');
  await fs.writeFile(indexPath, JSON.stringify({ schemaVersion: 99, provider: 'antigravity', accounts: [] }), 'utf8');
  await assert.rejects(
    () => vault.observe([{ identity: 'acct-user-1', plan: 'ultra' }], { identity: 'acct-user-1', plan: 'ultra' }),
    /newer version of AgentDeck/,
  );
  assert.equal(lockAcquisitions, 0, 'non-transient schema error must rethrow without acquiring write.lock');
});

test('Wave 9 P7: CodexSubagentReader cools down unknown-active sweeps and SessionTitleReader reads concurrently', async t => {
  const { home } = await temporaryHomes(t);
  const sessionsDir = join(home, 'codex-sessions');
  const dayDir = join(sessionsDir, '2026', '04', '01');
  await fs.mkdir(dayDir, { recursive: true });
  await fs.writeFile(join(dayDir, 'rollout-2026-04-01T10-00-00-known-session.jsonl'), '{"type":"session_meta"}\n', 'utf8');

  let now = 100_000;
  const reader = new CodexSubagentReader(sessionsDir, () => now);
  const active = new Set(['ghost-session-id']);

  await reader.read(active);

  const origReaddir = fs.readdir;
  let dayDirReads = 0;
  fs.readdir = (...args) => {
    if (String(args[0]) === dayDir) dayDirReads++;
    return origReaddir(...args);
  };
  t.after(() => { fs.readdir = origReaddir; });

  // Poll 3s later: unknown ID is within 10s cooldown -> 0 full-sweep dayDir reads
  now += 3_000;
  await reader.read(active);
  assert.equal(dayDirReads, 0, 'unknown active ID must not trigger full sweep during 10s cooldown');

  // Advance past 10s cooldown -> triggers retry sweep once
  now += 8_000;
  await reader.read(active);
  assert.ok(dayDirReads >= 1, 'sweep should resume after 10s unknown-active cooldown expires');
  fs.readdir = origReaddir;

  // SessionTitleReader concurrency (bounded to 6)
  const titleDir = join(home, 'title-transcripts');
  await fs.mkdir(titleDir, { recursive: true });
  const rows = [];
  const pathMap = new Map();
  for (let i = 0; i < 8; i++) {
    const id = `sess-title-${i}`;
    const file = join(titleDir, `${id}.jsonl`);
    await fs.writeFile(file, 'ok\n', 'utf8');
    rows.push({ provider: 'claude', sessionId: id, source: 'hook' });
    pathMap.set(id, file);
  }
  let activeReads = 0;
  let peakReads = 0;
  const titleReader = new SessionTitleReader(false, () => [], [{
    provider: 'claude',
    findTranscripts: async () => pathMap,
    readPrompt: async file => {
      activeReads++;
      peakReads = Math.max(peakReads, activeReads);
      await new Promise(resolve => setTimeout(resolve, 25));
      activeReads--;
      return `Prompt for ${file}`;
    },
  }]);
  const titles = await titleReader.read(rows);
  assert.equal(titles.size, 8);
  assert.ok(peakReads > 1 && peakReads <= 6, `expected concurrent title reads in (1, 6], got ${peakReads}`);
});

test('Wave 9 P8 + Shared Helpers + Disposal Symmetry: shared formatters, demand-driven LiveSessionsView timer, and webview memoization', async t => {
  // Shared runtime/shared helpers
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB');
  assert.equal(sanitizeProjectSegment('  My Repo / Feature!  '), 'My_Repo_Feature!');
  assert.equal(sanitizeProjectSegment('..'), 'project');
  const doubled = await mapConcurrent([1, 2, 3, 4], 2, async n => n * 2);
  assert.deepEqual(doubled, [2, 4, 6, 8]);

  const html = `<!doctype html><html><body>
    <div id="live-sessions"></div>
    <div id="live-feedback"></div>
    <div id="live-filter"><button data-provider="all"></button></div>
    <span id="live-count"></span>
    <span id="cursor-activity"></span><button id="cursor-hook-setup"></button>
    <span id="kimi-activity"></span><button id="kimi-hook-setup"></button>
    <div id="hook-setup-feedback"></div>
    <button id="title-settings"></button>
  </body></html>`;
  const dom = await loadWebviewModules(t, html);
  const { formatCompactTokens } = await dom.importModule('webview/dom.js');
  const { utf8ToBase64, UsageFormat } = await dom.importModule('webview/analytics/usage-components.js');
  const { LiveSessionsView } = await dom.importModule('webview/activity-live.js');
  const { DashboardState } = await dom.importModule('webview/state.js');
  const { ExportView } = await dom.importModule('webview/analytics/export-view.js');
  const { MilestonesView } = await dom.importModule('webview/analytics/milestones-view.js');
  const { SessionsView } = await dom.importModule('webview/analytics/sessions-view.js');
  const { InsightsView } = await dom.importModule('webview/analytics/insights-view.js');
  const { QuotaEvidenceView } = await dom.importModule('webview/analytics/quota-evidence.js');

  // Unified formatCompactTokens
  assert.equal(formatCompactTokens(-5), '0');
  assert.equal(formatCompactTokens(999), '999');
  assert.equal(formatCompactTokens(1_000), '1K');
  assert.equal(formatCompactTokens(1_000_001), '1M');
  assert.equal(formatCompactTokens(1_500_000), '1.5M');

  // Chunked utf8ToBase64 handles >64 KiB and multi-byte UTF-8 without stack overflow
  const largeText = 'AgentDeck 🚀 '.repeat(8000);
  const encoded = utf8ToBase64(largeText);
  assert.equal(Buffer.from(encoded, 'base64').toString('utf8'), largeText);

  // Demand-driven LiveSessionsView timer + pagehide/pageshow lifecycle
  const activeTimers = new Set();
  let nextTimerId = 1;
  dom.window.setInterval = () => {
    const id = nextTimerId++;
    activeTimers.add(id);
    return id;
  };
  dom.window.clearInterval = id => { activeTimers.delete(id); };

  const state = new DashboardState(undefined, () => undefined);
  const live = new LiveSessionsView(() => undefined, state, () => undefined);
  assert.equal(activeTimers.size, 0, 'idle LiveSessionsView must start 0 timers in constructor');

  const nowIso = new Date().toISOString();
  live.updateLive({
    type: 'live:update',
    activeCount: 1,
    rows: [{
      provider: 'codex',
      source: 'hook',
      sessionId: 'live-1',
      status: 'active',
      startedAt: nowIso,
      turnStartedAt: nowIso,
      last: { kind: 'agent.active', sourceEvent: 'PreInvocation', occurredAt: nowIso },
      dismissibleAt: Date.now() - 1000,
    }],
    tree: [{ key: 'codex:live-1', children: [] }],
  });
  assert.equal(activeTimers.size, 1, 'active session must start 1 live timer');

  dom.window.dispatchEvent(new dom.window.Event('pagehide'));
  assert.equal(activeTimers.size, 0, 'pagehide must stop live timer');

  dom.window.dispatchEvent(new dom.window.Event('pageshow'));
  assert.equal(activeTimers.size, 1, 'pageshow must resume live timer when active sessions remain');

  live.updateLive({
    type: 'live:update',
    activeCount: 0,
    rows: [{
      provider: 'codex',
      source: 'hook',
      sessionId: 'live-1',
      status: 'finished',
      startedAt: nowIso,
      turnStartedAt: nowIso,
      last: { kind: 'agent.finished', sourceEvent: 'Stop', occurredAt: nowIso },
      dismissibleAt: Date.now() - 1000,
    }],
    tree: [{ key: 'codex:live-1', children: [] }],
  });
  assert.equal(activeTimers.size, 0, 'terminal already-dismissible sessions must stop live timer');
  live.dispose();

  // Memoized analytics views render cleanly across repeated calls
  const prefs = { ...defaultAnalyticsPreferences(), enableAchievements: true };
  const format = new UsageFormat(prefs);
  const snapshot = {
    provider: 'codex',
    buckets: {
      '2026-04-01T10': {
        ...emptyUsageBucket(),
        turns: 3,
        sessions: 1,
        inputTokens: 5000,
        outputTokens: 1000,
        pricedTokens: 6000,
        totalTokens: 6000,
        costUsd: 0.25,
        byModel: { 'gpt-5.4': { tokens: 6000, turns: 3, costUsd: 0.25 } },
      },
    },
    sessionRows: [{
      sessionKey: 'sess-alpha-1',
      role: 'root',
      startedAt: '2026-04-01T10:00:00.000Z',
      lastActiveAt: '2026-04-01T10:30:00.000Z',
      usage: {
        ...emptyUsageBucket(),
        turns: 3,
        totalTokens: 6000,
        pricedTokens: 6000,
        costUsd: 0.25,
        byModel: { 'gpt-5.4': { tokens: 6000, turns: 3, costUsd: 0.25 } },
      },
    }],
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
  };
  const timeline = new AnalyticsTimeline(snapshot.buckets, { timeZone: 'UTC', now: Date.parse('2026-04-01T12:00:00.000Z') });

  const exportView = new ExportView(() => undefined);
  exportView.setPreview({ previewId: 'prev-12345678', format: 'svg-activity-heatmap', content: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
  const exportRender1 = exportView.render(timeline, format, () => undefined, snapshot, prefs);
  const exportRender2 = exportView.render(timeline, format, () => undefined, snapshot, prefs);
  assert.equal(exportRender1[0].querySelector('img')?.src, exportRender2[0].querySelector('img')?.src);

  const milestonesView = new MilestonesView(() => undefined);
  const ms1 = milestonesView.render(timeline, format, () => undefined, snapshot, prefs);
  const ms2 = milestonesView.render(timeline, format, () => undefined, snapshot, prefs);
  assert.ok(ms1[0].querySelectorAll('img.milestone-badge-svg').length > 0);
  assert.equal(ms1[0].querySelector('img.milestone-badge-svg')?.src, ms2[0].querySelector('img.milestone-badge-svg')?.src);

  const sessionsView = new SessionsView(() => undefined);
  const sess1 = sessionsView.render(timeline, format, () => undefined, snapshot);
  const sess2 = sessionsView.render(timeline, format, () => undefined, snapshot);
  assert.equal(sess1[0].querySelectorAll('tbody tr').length, 1);
  assert.equal(sess2[0].querySelectorAll('tbody tr').length, 1);

  const insightsView = new InsightsView(() => undefined);
  const ins1 = insightsView.render(timeline, format, () => undefined, snapshot, prefs);
  const ins2 = insightsView.render(timeline, format, () => undefined, snapshot, prefs);
  assert.equal(ins1.length, 1);
  assert.equal(ins2.length, 1);

  const evidenceView = new QuotaEvidenceView();
  const qCard1 = evidenceView.history({ status: 'available', samples: [] }, 'all', timeline, 'today', format);
  const qCard2 = evidenceView.history({ status: 'available', samples: [] }, 'all', timeline, 'today', format);
  assert.equal(qCard1.querySelector('h2')?.textContent, 'Quota history');
  assert.equal(qCard2.querySelector('h2')?.textContent, 'Quota history');
});

test('Wave 9 OOP: AnalyticsEvidenceLoader and AnalyticsRefreshController enforce scope guards and refresh lifecycle', async () => {
  // AnalyticsEvidenceLoader scope-guard cancellation
  const posted = [];
  let resolveAccounts;
  const loader = new AnalyticsEvidenceLoader(
    {
      isVisible: () => true,
      post: (_session, message) => posted.push(message),
    },
    () => new Promise(resolve => { resolveAccounts = resolve; }),
    {
      historyFor: async () => [],
      weeklyFor: async () => ({ status: 'unavailable', reason: 'unsupported' }),
    },
  );
  const session = {
    provider: 'codex',
    tab: 'allTime',
    ready: true,
    reader: { snapshot: () => undefined },
    accountId: 'all',
    preferredAccountId: 'all',
    accounts: { codex: [], claude: [], antigravity: [] },
    preferencesLoaded: true,
    preferences: defaultAnalyticsPreferences(),
  };
  loader.loadAccounts(session);
  // Clear pending reads before promise resolves (simulates panel hide)
  loader.clearPendingReads(session);
  resolveAccounts([{ accountId: 'acct_1', provider: 'codex', label: 'A', storageMode: 'vault-file', authState: 'ok', resetGrantCount: 0, isActive: true }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(posted.length, 0, 'cleared pending account read must not post stale accounts');

  // AnalyticsRefreshController unified merged/live snapshot collection and background mode reconfiguration
  const mergedCodex = { provider: 'codex', capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false } };
  const liveCodex = { provider: 'codex', updatedAt: '2026-04-01T00:00:00.000Z', capabilities: mergedCodex.capabilities };
  let cancelCalls = 0;
  let refreshCalls = 0;
  let bgMode = 'off';
  const refreshSession = {
    provider: 'codex',
    ready: true,
    preferences: defaultAnalyticsPreferences(),
    reader: {
      hydrate: async () => mergedCodex,
      snapshot: provider => (provider === 'codex' ? mergedCodex : undefined),
      liveSnapshot: provider => (provider === 'codex' ? liveCodex : undefined),
      refresh: async () => {
        refreshCalls++;
        return mergedCodex;
      },
      invalidate: () => undefined,
      cancel: () => { cancelCalls++; },
      dispose: () => undefined,
    },
  };
  const refreshController = new AnalyticsRefreshController(
    {
      isVisible: () => true,
      post: () => undefined,
      sendSnapshot: () => undefined,
      onSnapshotRefreshed: () => undefined,
      onCachedSnapshotPresent: () => undefined,
      onCompareUpdated: () => undefined,
    },
    () => refreshSession.reader,
    { preferences: async () => defaultAnalyticsPreferences() },
    () => bgMode,
    60_000,
  );
  assert.deepEqual(refreshController.collectSnapshots(refreshSession, 'merged'), [mergedCodex]);
  assert.deepEqual(refreshController.collectSnapshots(refreshSession, 'live'), [liveCodex]);

  bgMode = 'whenExplorerOpen';
  refreshController.reconfigureBackgroundIndex(refreshSession);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(refreshCalls, 1, 'switching backgroundIndexMode away from off should trigger automatic refresh');
  refreshController.stopRefresh(refreshSession);
  assert.equal(refreshSession.timer, undefined);
  assert.equal(refreshSession.pass, undefined);
  assert.equal(cancelCalls, 0);
});
