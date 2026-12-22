const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { mkdir, readdir, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { setImmediate, setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { JSDOM } = require('jsdom');
const { AnalyticsMaintenance, AnalyticsStateStore } = require('../dist/runtime/analytics');
const { emptyUsageBucket } = require('../dist/shared/analytics-buckets');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences');
const { tempDirectory } = require('./helpers/fixture.cjs');
const { EventEmitter, loadExtensionModule } = require('./helpers/vscode.cjs');

function panelFixture() {
  const disposal = new EventEmitter();
  const messages = new EventEmitter();
  const viewState = new EventEmitter();
  const posted = [];
  const panel = {
    viewColumn: 1,
    visible: true,
    disposed: false,
    webview: {
      cspSource: 'https://fixture.invalid',
      asWebviewUri: path => path,
      onDidReceiveMessage: messages.event,
      postMessage: message => { posted.push(message); return Promise.resolve(true); },
    },
    reveal() {},
    dispose() { this.disposed = true; disposal.fire(); },
    onDidDispose: disposal.event,
    onDidChangeViewState: viewState.event,
  };
  return {
    panel, posted,
    receive: request => messages.fire(request),
    setVisible(visible) { panel.visible = visible; viewState.fire({ webviewPanel: panel }); },
  };
}

function mountAnalyticsDom(t) {
  const html = `<!DOCTYPE html><body><main>
    <header class="analytics-header"><h1>Usage Analytics</h1><div class="analytics-actions">
      <p id="status" role="status"></p><button id="refresh" type="button" disabled></button><button id="cancel" type="button" disabled></button>
    </div></header>
    <div id="providers" role="tablist"></div><div id="accounts" hidden></div><p id="account-scope" hidden></p>
    <section id="provider-panel" role="tabpanel"><div id="view-tabs" role="tablist" hidden></div><section id="analytics-view"></section></section>
  </main></body>`;
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://fixture.invalid/' });
  t.after(() => dom.window.close());
  const outgoing = [];
  dom.window.acquireVsCodeApi = () => ({
    postMessage: message => outgoing.push(structuredClone(message)),
    setState() {},
  });
  dom.window.eval(readFileSync(join(__dirname, '..', 'media', 'analytics', 'analytics.js'), 'utf8'));
  const send = message => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: message }));
  return { document: dom.window.document, outgoing, send };
}

test('Data & Settings renders preferences, validates custom pricing JSON, formats approximate currency, and shows value-free inventory', t => {
  const { document, outgoing, send } = mountAnalyticsDom(t);
  const capabilities = { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false };
  const bucket = emptyUsageBucket();
  bucket.turns = 1;
  bucket.sessions = 1;
  bucket.inputTokens = 1000;
  bucket.outputTokens = 500;
  bucket.totalTokens = 1500;
  bucket.pricedTokens = 1500;
  bucket.costUsd = 2;
  const todayHour = new Date().toISOString().slice(0, 13);
  const snapshot = { provider: 'codex', capabilities, buckets: { [todayHour]: bucket } };

  send({
    type: 'analytics:init',
    activeProvider: 'codex',
    activeAccountId: 'all',
    activeTab: 'settings',
    accountsByProvider: { codex: [], claude: [], antigravity: [] },
    snapshots: { codex: snapshot },
    preferences: defaultAnalyticsPreferences(),
    capabilities: { codex: capabilities },
  });
  send({
    type: 'analytics:inventory',
    entries: [
      { category: 'index', location: 'agentdeck-analytics', provider: 'codex', count: 1, bytes: 2048,
        schemaVersion: 1, fileModifiedRange: { oldest: '2026-12-10T00:00:00Z', newest: '2026-12-12T00:00:00Z' }, network: 'none' },
      { category: 'pricing', location: 'agentdeck-analytics', count: 1, bytes: 4096,
        schemaVersion: 1, fileModifiedRange: { oldest: '2026-12-12T00:00:00Z', newest: '2026-12-12T00:00:00Z' }, network: 'manual-pricing-refresh' },
    ],
  });

  // Inventory table is rendered and value-free.
  const inventoryRegion = document.querySelector('[aria-label="Local derived analytics inventory"]');
  assert.ok(inventoryRegion);
  assert.match(inventoryRegion.textContent, /index/);
  assert.match(inventoryRegion.textContent, /Codex/);
  assert.match(inventoryRegion.textContent, /2\.0 KB/);
  assert.match(inventoryRegion.textContent, /Manual pricing refresh/);

  // Changing currency sends patchPreferences; switching to Today shows approximate currency prefix.
  outgoing.length = 0;
  const currency = document.querySelector('[data-focus-id="settings-currency"]');
  currency.value = 'EUR';
  currency.dispatchEvent(new document.defaultView.Event('change'));
  assert.deepEqual(outgoing, [{ type: 'analytics:patchPreferences', patch: { displayCurrency: 'EUR' } }]);

  // Invalid custom pricing JSON fails client-side validation with zero RPC.
  outgoing.length = 0;
  const pricing = document.querySelector('[data-focus-id="settings-custom-pricing"]');
  pricing.value = '{not-json';
  pricing.dispatchEvent(new document.defaultView.Event('input'));
  document.querySelector('[data-focus-id="settings-save-pricing"]').click();
  assert.equal(outgoing.length, 0);
  assert.ok(document.querySelector('[role="alert"]'));

  // Valid custom pricing JSON saves via patchPreferences.
  pricing.value = '{"gpt-5.3-codex": {"input": 2, "output": 8}}';
  pricing.dispatchEvent(new document.defaultView.Event('input'));
  document.querySelector('[data-focus-id="settings-save-pricing"]').click();
  assert.deepEqual(outgoing, [{
    type: 'analytics:patchPreferences',
    patch: { customModelPricingJson: '{"gpt-5.3-codex": {"input": 2, "output": 8}}' },
  }]);

  // Manual LiteLLM refresh and modal-confirmed actions emit expected RPC.
  outgoing.length = 0;
  document.querySelector('[data-focus-id="settings-refresh-pricing"]').click();
  document.querySelector('[data-focus-id="settings-rebuild-provider"]').click();
  document.querySelector('[data-focus-id="settings-clear-all"]').click();
  assert.deepEqual(outgoing, [
    { type: 'analytics:refreshPricing' },
    { type: 'analytics:dataAction', action: 'rebuildIndex', provider: 'codex' },
    { type: 'analytics:dataAction', action: 'clearAllDerived' },
  ]);

  // Verify approximate currency rendering on Today after preferences update.
  send({ type: 'analytics:preferences', preferences: { ...defaultAnalyticsPreferences(), displayCurrency: 'EUR' } });
  send({ type: 'analytics:navigate', tab: 'today' });
  assert.match(document.getElementById('analytics-view').textContent, /≈/);
});

test('AnalyticsMaintenanceController requires native modal confirmation and restricts deletion to intended derived data', async t => {
  const root = await tempDirectory(t, 'AgentDeck maintenance ');
  const analyticsDir = join(root, 'analytics');
  const sourceLog = join(root, 'source-rollout.jsonl');
  await mkdir(analyticsDir, { recursive: true });
  await writeFile(sourceLog, '{"type":"session_meta"}\n');

  const state = new AnalyticsStateStore(analyticsDir);
  await state.handle('home', root); // creates salt.key
  await state.updatePreferences({ displayCurrency: 'EUR' });
  const hash = 'a'.repeat(64);
  await writeFile(join(analyticsDir, `codex-${hash}.index.json`),
    JSON.stringify({ schemaVersion: 1, provider: 'codex', homeHash: hash, updatedAt: '2026-12-12T00:00:00Z', files: {} }));
  await writeFile(join(analyticsDir, 'pricing-cache.json'),
    JSON.stringify({ schemaVersion: 1, fetchedAt: '2026-12-12T00:00:00Z', entryCount: 0, rates: {} }));

  const maintenance = new AnalyticsMaintenance(analyticsDir);
  const warnings = [];
  const mutations = [];
  let modalAnswer;
  let rebuiltProviders = [];
  let pricingRefreshes = 0;

  const { AnalyticsMaintenanceController } = loadExtensionModule(t, 'analytics-maintenance', {
    ProgressLocation: { Notification: 15 },
    window: {},
  });
  const ui = {
    showQuickPick: async items => items[0],
    showWarningMessage: async (message, options, confirm) => {
      warnings.push({ message, modal: options?.modal });
      return modalAnswer === 'confirm' ? confirm : undefined;
    },
    showInformationMessage: async () => undefined,
    withProgress: async (_opts, task) => task({}, { onCancellationRequested() {} }),
  };
  const controller = new AnalyticsMaintenanceController(
    () => true,
    () => ({
      get: provider => ({
        refresh: async opts => {
          assert.equal(opts.rebuild, true);
          rebuiltProviders.push(provider);
          return { provider, capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false } };
        },
      }),
    }),
    maintenance,
    { refreshLiteLlm: async () => ({ fetchedAt: '2026-12-12T00:00:00Z', entryCount: ++pricingRefreshes * 10 }) },
    event => mutations.push(event),
    ui,
  );
  t.after(() => controller.dispose());

  // Declining modal leaves everything untouched.
  modalAnswer = 'cancel';
  const cancelledRebuild = await controller.rebuildIndex('codex');
  assert.equal(cancelledRebuild.changed, false);
  assert.deepEqual(rebuiltProviders, []);
  assert.equal(warnings.at(-1).modal, true);

  const cancelledClear = await controller.clearDerivedData('all');
  assert.equal(cancelledClear.changed, false);
  assert.ok((await readdir(analyticsDir)).includes(`codex-${hash}.index.json`));

  assert.equal((await controller.clearDerivedData('resetUi')).changed, false);
  assert.equal((await state.preferences()).displayCurrency, 'EUR');
  modalAnswer = 'confirm';
  assert.equal((await controller.clearDerivedData('resetUi')).changed, true);
  assert.equal((await state.preferences()).displayCurrency, 'USD');
  assert.equal(mutations.at(-1).resetUi, true);
  assert.equal((await controller.clearDerivedData('resetUi')).changed, true);
  assert.match(warnings.at(-1).message, /sharing destinations/);

  // Confirming rebuild runs only for the requested provider.
  modalAnswer = 'confirm';
  const rebuilt = await controller.rebuildIndex('codex');
  assert.equal(rebuilt.changed, true);
  assert.deepEqual(rebuiltProviders, ['codex']);

  // Manual pricing refresh triggers single-flight catalog refresh and mutation.
  const pricing = await controller.refreshPricing();
  assert.equal(pricing.changed, true);
  assert.equal(pricingRefreshes, 1);

  // Confirming clearDerivedData deletes derived files but preserves salt.key and provider source logs.
  const cleared = await controller.clearDerivedData('all');
  assert.equal(cleared.changed, true);
  const remaining = await readdir(analyticsDir);
  assert.ok(remaining.includes('salt.key'));
  assert.ok(!remaining.includes(`codex-${hash}.index.json`));
  assert.ok(!remaining.includes('pricing-cache.json'));
  assert.ok(!remaining.includes('preferences.json'));
  assert.equal(readFileSync(sourceLog, 'utf8'), '{"type":"session_meta"}\n');
  assert.ok(mutations.some(event => event.preferencesChanged === true));
});

test('AnalyticsPanel scopes settings mutations to the Data & Settings tab and respects backgroundIndex off', async t => {
  const opened = panelFixture();
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 }, window: { createWebviewPanel: () => opened.panel },
  });
  let preferences = defaultAnalyticsPreferences();
  const saved = [];
  let scans = 0;
  let hydrations = 0;
  let pricingCalls = 0;
  let mode = 'off';
  const snapshot = { provider: 'codex', capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false } };
  const reader = {
    snapshot: () => undefined,
    hydrate: async () => { hydrations++; return snapshot; },
    refresh: async () => { scans++; return snapshot; },
    invalidate() {},
    cancel() {},
    dispose() {},
  };
  const analytics = new AnalyticsPanel('extension', () => true, {
    createReader: () => reader,
    state: {
      preferences: async () => preferences,
      updatePreferences: async patch => { saved.push(patch); preferences = { ...preferences, ...patch }; return preferences; },
    },
    readAccounts: async () => [],
    evidence: { historyFor: async () => [], weeklyFor: async () => undefined },
    maintenance: {
      inventory: async () => [],
      refreshPricing: async () => { pricingCalls++; return { level: 'info', message: 'Refreshed', changed: true }; },
      rebuildIndex: async () => ({ level: 'info', message: 'Rebuilt', changed: true }),
      clearDerivedData: async () => ({ level: 'info', message: 'Cleared', changed: true }),
    },
    backgroundIndexMode: () => mode,
  });
  t.after(() => analytics.dispose());

  // With backgroundIndex === 'off', opening Explorer hydrates cache but performs 0 automatic scans.
  analytics.open({ provider: 'codex', tab: 'today' });
  opened.receive({ type: 'analytics:ready' });
  await setImmediate();
  assert.equal(hydrations, 1);
  assert.equal(scans, 0);

  // Settings mutations are ignored while on Today tab.
  opened.receive({ type: 'analytics:patchPreferences', patch: { displayCurrency: 'EUR' } });
  opened.receive({ type: 'analytics:refreshPricing' });
  await setImmediate();
  assert.deepEqual(saved, []);
  assert.equal(pricingCalls, 0);

  // Manual Refresh still works under backgroundIndex === 'off'.
  opened.receive({ type: 'analytics:refresh' });
  await setImmediate();
  assert.equal(scans, 1);

  // Switching to Data & Settings authorizes H3/H4/H5 preference patches and pricing refresh.
  opened.receive({ type: 'analytics:selectTab', tab: 'settings' });
  opened.receive({ type: 'analytics:patchPreferences', patch: { enableAchievements: true } });
  opened.receive({ type: 'analytics:patchPreferences', patch: { displayCurrency: 'JPY' } });
  opened.receive({ type: 'analytics:refreshPricing' });
  await setImmediate();
  assert.deepEqual(saved, [{ enableAchievements: true }, { displayCurrency: 'JPY' }]);
  assert.equal(pricingCalls, 1);
  assert.ok(opened.posted.some(message => message.type === 'analytics:inventory'));
});

test('Settings confirms scoped history deletion and recreates the Explorer after a sharing reset', async t => {
  const opened = panelFixture();
  let confirm = false;
  let cleared = 0;
  let readers = 0;
  let invalidations = 0;
  let discarded = 0;
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 }, window: {
      createWebviewPanel: () => opened.panel,
      showQuickPick: async choices => choices[0],
      showWarningMessage: async (message, options, button) => {
        assert.ok(options.modal);
        assert.match(message, /Codex native history/);
        return confirm ? button : undefined;
      },
    },
  });
  const analytics = new AnalyticsPanel('extension', () => true, {
    createReader: () => {
      readers++;
      return { snapshot: () => undefined, hydrate: async () => undefined, dispose() {}, cancel() {} };
    },
    state: { preferences: async () => defaultAnalyticsPreferences() },
    readAccounts: async () => [],
    maintenance: { inventory: async () => [] },
    evidence: { historyFor: async () => [] },
    historyClear: { choices: async () => [{ label: 'Codex native history', clear: async current => {
      assert.equal(current(), true);
      cleared++;
      return true;
    } }] },
    backgroundIndexMode: () => 'off',
    exporter: { clearPreviews: () => { discarded++; } },
    advice: { invalidateConsent: () => { invalidations++; } },
    secrets: { delete: () => assert.fail('Reset must preserve the secret') },
  });
  t.after(() => analytics.dispose());
  analytics.open({ provider: 'codex', tab: 'settings' });
  opened.receive({ type: 'analytics:ready' });
  await setImmediate();
  const request = { type: 'analytics:dataAction', action: 'clearQuotaHistory', provider: 'codex' };
  opened.receive(request);
  await setImmediate();
  assert.equal(cleared, 0);
  confirm = true;
  opened.receive({ ...request, provider: 'claude' });
  opened.receive(request);
  await setImmediate();
  assert.equal(cleared, 1);
  analytics.handleMutation({ resetUi: true });
  assert.equal(readers, 2);
  assert.equal(invalidations, 1);
  assert.equal(discarded, 1);
  opened.receive({ type: 'analytics:ready' });
  await setImmediate();
  assert.equal(opened.posted.filter(message => message.type === 'analytics:init').length, 2);
});

test('AnalyticsBackgroundIndexer stays idle under whenExplorerOpen/off/disabled and pauses, cancels, and disposes cleanly under idle', async t => {
  const { AnalyticsBackgroundIndexer } = loadExtensionModule(t, 'analytics-background', {});
  let enabled = true;
  let mode = 'whenExplorerOpen';
  let created = 0;
  const refreshed = [];
  const cancelled = [];
  let disposedCoordinators = 0;
  let pendingResolve;

  const makeCoordinator = () => {
    created++;
    return {
      refresh: provider => {
        refreshed.push(provider);
        if (provider === 'codex' && !pendingResolve) {
          return new Promise(resolve => { pendingResolve = resolve; });
        }
        return Promise.resolve(undefined);
      },
      cancel: provider => {
        cancelled.push(provider);
        pendingResolve?.(undefined);
        pendingResolve = undefined;
      },
      dispose: () => { disposedCoordinators++; },
    };
  };

  // Default whenExplorerOpen creates zero coordinators and performs zero scans.
  const indexer = new AnalyticsBackgroundIndexer(() => enabled, () => mode, makeCoordinator, true, {
    idleDelayMs: 25, intervalMs: 500,
  });
  t.after(() => indexer.dispose());
  await delay(60);
  assert.equal(created, 0);
  assert.deepEqual(refreshed, []);

  // Switching to idle starts indexing after idleDelayMs; blurring window cancels the active pass.
  mode = 'idle';
  indexer.reconfigure();
  await delay(50);
  assert.equal(created, 1);
  assert.deepEqual(refreshed, ['codex']);

  indexer.setFocused(false);
  assert.deepEqual(cancelled, ['codex']);

  // Refocusing while paused by open Explorer stays paused; unpausing resumes indexing.
  indexer.setPaused(true);
  indexer.setFocused(true);
  await delay(50);
  assert.equal(refreshed.length, 1);

  indexer.setPaused(false);
  await delay(50);
  assert.ok(refreshed.length >= 2);

  // Disabling analytics cancels and disposes coordinator with zero further scans.
  enabled = false;
  indexer.reconfigure();
  assert.equal(disposedCoordinators, 1);
  const countAtDisable = refreshed.length;
  await delay(60);
  assert.equal(refreshed.length, countAtDisable);

  // Re-enabling under 'off' creates zero new coordinators.
  enabled = true;
  mode = 'off';
  indexer.reconfigure();
  await delay(60);
  assert.equal(created, 1);
});
