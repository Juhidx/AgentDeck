'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { buildSync } = require('esbuild');
const { JSDOM } = require('jsdom');
const { tempDirectory } = require('./helpers/fixture.cjs');

const { GitProjectResolver, isSafeGitPointer, resolvePortableProjectKeySync } = require('../dist/runtime/analytics/project-identity');
const { LiteLlmPricingCache } = require('../dist/runtime/analytics/pricing-cache');
const { PricingCatalog } = require('../dist/runtime/analytics/pricing');
const { AnalyticsIndexStore } = require('../dist/runtime/analytics/index-store');
const { LockedJsonStore } = require('../dist/runtime/analytics/locked-json-store');
const { AnalyticsRuntimeContext } = require('../dist/runtime/analytics/registry');
const { AnalyticsWorkerClient } = require('../dist/runtime/analytics/worker-client');
const { AnalyticsArchiveStore } = require('../dist/runtime/analytics/portable-archive');

async function loadWebviewModule(directory, rel) {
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
}

test('Wave 12 C-1: async GitProjectResolver rejects UNC and null-byte gitdir pointers identically to sync', async t => {
  assert.equal(isSafeGitPointer('\\\\evil-host\\share\\repo\\.git'), false);
  assert.equal(isSafeGitPointer('//evil-host/share/repo/.git'), false);
  assert.equal(isSafeGitPointer('subdir\0.git'), false);
  assert.equal(isSafeGitPointer('../worktrees/main'), true);

  const root = await tempDirectory(t, 'AgentDeck Wave12 unc ');
  const repo = join(root, 'untrusted-repo');
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(join(repo, '.git'), 'gitdir: \\\\127.0.0.1\\nonexistent\\share\\.git\n');

  const resolver = new GitProjectResolver();
  const asyncIdentity = await resolver.resolve(repo);
  const syncKey = resolvePortableProjectKeySync(repo);
  assert.equal(syncKey, undefined);
  assert.ok(asyncIdentity.projectKey.startsWith('folder:'), `expected folder fallback, got ${asyncIdentity.projectKey}`);
});

test('Wave 12 P1-5: PricingCatalog, LiteLlmPricingCache, AnalyticsIndexStore, and LockedJsonStore cache unchanged reads', async t => {
  const dir = await tempDirectory(t, 'AgentDeck Wave12 caches ');
  const pricingStore = new LiteLlmPricingCache(dir, async () => Response.json({
    'custom-litellm-model': { mode: 'chat', input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 },
  }));
  const catalog = new PricingCatalog(undefined, pricingStore);
  await catalog.refreshLiteLlm();

  const realOpen = fs.open;
  let pricingOpens = 0;
  let indexOpens = 0;
  let lockedOpens = 0;
  t.mock.method(fs, 'open', (filePath, ...args) => {
    const p = String(filePath);
    if (p.endsWith('pricing-cache.json')) pricingOpens++;
    if (p.endsWith('.index.json')) indexOpens++;
    if (p.endsWith('cached-store.json')) lockedOpens++;
    return realOpen(filePath, ...args);
  });

  await catalog.load();
  await catalog.load();
  await catalog.load();
  assert.equal(pricingOpens, 1, 'unchanged pricing-cache.json should be read once via FileReadCache');
  assert.equal(catalog.resolve('custom-litellm-model', { mode: 'strict' }).source, 'litellm');

  const indexStore = new AnalyticsIndexStore(dir);
  const target = { provider: 'codex', homeHash: 'a'.repeat(64) };
  await indexStore.rebuild(target, async () => ({
    schemaVersion: 1, provider: 'codex', homeHash: target.homeHash,
    updatedAt: '2026-12-20T12:00:00.000Z', files: {},
  }));
  indexOpens = 0;
  assert.ok(await indexStore.read(target));
  assert.ok(await indexStore.read(target));
  assert.equal(indexOpens, 1, 'unchanged analytics checkpoint should be served from FileReadCache');

  const jsonStore = new LockedJsonStore({
    filePath: join(dir, 'cached-store.json'),
    lockPath: join(dir, 'cached-store.lock'),
    maxBytes: 64 * 1024,
    parse: raw => (raw && typeof raw === 'object' ? raw : undefined),
    empty: () => ({ count: 0 }),
    cache: true,
  });
  await jsonStore.update(() => ({ content: JSON.stringify({ count: 7 }), result: undefined }));
  lockedOpens = 0;
  assert.deepEqual(await jsonStore.read(), { count: 7 });
  assert.deepEqual(await jsonStore.read(), { count: 7 });
  assert.equal(lockedOpens, 1, 'LockedJsonStore({ cache: true }) should cache unchanged reads');
  await jsonStore.update(() => ({ content: JSON.stringify({ count: 8 }), result: undefined }));
  assert.deepEqual(await jsonStore.read(), { count: 8 });

  const ctx = new AnalyticsRuntimeContext();
  t.after(() => ctx.dispose());
  assert.equal(ctx.pricingFor(''), ctx.pricing);
});

test('Wave 12 P2-1 & P2-2: partitionWarmScan caches parent-dir realpath and ArchiveStore checks key without re-resolving', async t => {
  const root = await tempDirectory(t, 'AgentDeck Wave12 warm ');
  const sub = join(root, '2026', '12', '20');
  await fs.mkdir(sub, { recursive: true });
  const files = [];
  for (let index = 0; index < 5; index++) {
    const rel = `2026/12/20/session-${index}.jsonl`;
    const full = join(root, rel);
    await fs.writeFile(full, JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-20T10:00:00.000Z',
      sessionId: `sess-${index}`,
      requestId: `req-${index}`,
      message: { id: `msg-${index}`, model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 10 } },
    }) + '\n');
    files.push({ relativePath: rel, handle: String(index + 1).repeat(64) });
  }

  const identityNamespace = 'f'.repeat(64);
  const worker = new AnalyticsWorkerClient();
  t.after(() => worker.dispose());
  const cold = await worker.scan({ root, files, previous: {}, claude: { identityNamespace } });
  const previous = Object.fromEntries(files.map(f => [f.handle, cold.files[f.handle].cursor]));

  const realRealpath = fs.realpath;
  let realpathCalls = 0;
  t.mock.method(fs, 'realpath', (p, ...args) => {
    realpathCalls++;
    return realRealpath(p, ...args);
  });

  const warm = await worker.scan({ root, files, previous, claude: { identityNamespace } });
  assert.equal(Object.keys(warm.files).length, 5);
  // 1 call for canonicalRoot + 1 call for the shared parent directory (not 5 per-file calls).
  assert.ok(realpathCalls <= 2, `expected <= 2 realpath calls for 5 files in same dir, got ${realpathCalls}`);

  const archiveDir = await tempDirectory(t, 'AgentDeck Wave12 archive ');
  let resolveCalls = 0;
  const fakeGit = {
    async resolve() {
      resolveCalls++;
      return { projectKey: 'git:github.com/org/repo', label: 'repo' };
    },
  };
  const archive = new AnalyticsArchiveStore(archiveDir, undefined, undefined, fakeGit);
  await archive.setLedgerEnabled(root, true);
  assert.equal(resolveCalls, 1);
  assert.equal(await archive.isProjectKeyLedgerEnabled('git:github.com/org/repo'), true);
  assert.equal(resolveCalls, 1, 'isProjectKeyLedgerEnabled must not re-run GitProjectResolver.resolve');
});

test('Wave 12 P2-3: LiveSessionsView uses one-shot dismiss timer and pauses timers while hidden', async t => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="live-sessions"></div>
    <div id="live-feedback"></div>
    <div id="live-filter"><button data-provider="all"></button></div>
    <span id="live-count"></span>
    <span id="cursor-activity"></span><button id="cursor-hook-setup"></button>
    <span id="kimi-activity"></span><button id="kimi-hook-setup"></button>
    <div id="hook-setup-feedback"></div>
    <button id="title-settings"></button>
  </body></html>`, { pretendToBeVisual: true });
  const globals = { window: dom.window, document: dom.window.document };
  for (const name of [
    'Element', 'HTMLElement', 'HTMLButtonElement', 'HTMLDivElement', 'HTMLDetailsElement',
    'HTMLFieldSetElement', 'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement',
    'HTMLTextAreaElement', 'HTMLTimeElement', 'MessageEvent', 'Option', 'Text', 'Event',
  ]) {
    if (dom.window[name] !== undefined) globals[name] = dom.window[name];
  }
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  t.after(() => {
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });

  const modDir = await tempDirectory(t, 'AgentDeck Wave12 DOM ');
  await fs.writeFile(join(modDir, 'package.json'), '{"type":"module"}');
  const { LiveSessionsView } = await loadWebviewModule(modDir, 'webview/activity-live.js');
  const { DashboardState } = await loadWebviewModule(modDir, 'webview/state.js');

  let intervals = 0;
  let timeouts = 0;
  let clearedIntervals = 0;
  let lastTimeoutCallback;
  dom.window.setInterval = () => ++intervals;
  dom.window.clearInterval = () => { clearedIntervals++; };
  dom.window.setTimeout = cb => {
    lastTimeoutCallback = cb;
    return ++timeouts;
  };
  dom.window.clearTimeout = () => { lastTimeoutCallback = undefined; };

  const state = new DashboardState(undefined, () => undefined);
  const view = new LiveSessionsView(() => undefined, state, () => undefined);

  const now = Date.now();
  // Completed session still within 30m retention -> schedules one-shot setTimeout, NOT 1Hz setInterval.
  view.updateLive({
    type: 'live:update',
    activeCount: 0,
    rows: [{
      provider: 'codex', source: 'hook', sessionId: 'done-1', status: 'finished',
      startedAt: new Date(now - 60_000).toISOString(),
      last: { kind: 'agent.finished', sourceEvent: 'Stop', occurredAt: new Date(now - 5_000).toISOString() },
      dismissibleAt: now + 60_000,
    }],
    tree: [{ key: 'codex:done-1', children: [] }],
  });
  assert.equal(intervals, 0, 'completed sessions should not start a 1Hz setInterval');
  assert.ok(timeouts >= 1, 'completed session should schedule a one-shot dismiss setTimeout');
  assert.equal(dom.window.document.querySelector('button[data-focus-id="remove:codex:done-1"]'), null);

  // Regression: if the Live tab panel is [hidden] when the one-shot dismiss timer fires,
  // it must still re-render the row so the dismiss button is present when switching back.
  const livePanel = dom.window.document.getElementById('live-sessions');
  livePanel.setAttribute('hidden', '');
  const realNow = Date.now;
  Date.now = () => now + 61_000;
  try {
    lastTimeoutCallback();
  } finally {
    Date.now = realNow;
  }
  const removeBtn = dom.window.document.querySelector('button[data-focus-id="remove:codex:done-1"]');
  assert.ok(removeBtn && removeBtn.textContent === 'Remove this row', 'one-shot dismiss timer must still render the dismiss button while another tab is active');
  livePanel.removeAttribute('hidden');

  // Active session starts 1Hz setInterval, then visibilitychange(hidden) clears it.
  view.updateLive({
    type: 'live:update',
    activeCount: 1,
    rows: [{
      provider: 'codex', source: 'hook', sessionId: 'run-1', status: 'active',
      startedAt: new Date(now - 10_000).toISOString(),
      turnStartedAt: new Date(now - 5_000).toISOString(),
      last: { kind: 'agent.active', sourceEvent: 'TurnStarted', occurredAt: new Date(now - 2_000).toISOString() },
      dismissibleAt: now - 1_000,
    }],
    tree: [{ key: 'codex:run-1', children: [] }],
  });
  assert.equal(intervals, 1);
  Object.defineProperty(dom.window.document, 'hidden', { configurable: true, value: true });
  dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
  assert.equal(clearedIntervals, 1, 'visibilitychange to hidden must stop the 1Hz interval');
  view.dispose();
});
