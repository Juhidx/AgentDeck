const assert = require('node:assert/strict');
const { setImmediate } = require('node:timers/promises');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');
const { emptyUsageBucket } = require('../dist/shared/analytics-buckets');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences');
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
    reveals: 0,
    webview: {
      cspSource: 'https://fixture.invalid',
      asWebviewUri: path => path,
      onDidReceiveMessage: messages.event,
      postMessage: message => { posted.push(message); return Promise.resolve(true); },
    },
    reveal() { this.reveals++; },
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

test('Analytics editor mounts lazily, hydrates cached usage, and cancels work on hide and close', async t => {
  const opened = panelFixture();
  const duplicate = panelFixture();
  const pending = [];
  const cancelled = [];
  const capabilities = { tokens: true, costs: true, sessions: true, projects: false, content: false,
    branches: false, quotaHistory: false };
  const snapshot = { provider: 'claude', capabilities };
  const accounts = [{ accountId: 'acct_work', label: 'Work' }, { accountId: 'acct_personal', label: 'Personal' }];
  const reader = {
    snapshot: provider => provider === 'claude' ? snapshot : undefined,
    hydrate: async () => undefined,
    refresh: provider => new Promise(resolve => pending.push({ resolve, provider })),
    cancel: provider => cancelled.push(provider),
    disposed: false,
    dispose() { this.disposed = true; },
  };
  let enabled = false;
  let readers = 0;
  const creations = [];
  const { AnalyticsPanel, analyticsViewType } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 },
    window: { createWebviewPanel: (...args) => { creations.push(args); return opened.panel; } },
  });
  const analytics = new AnalyticsPanel('extension', () => enabled, () => { readers++; return reader; }, {
    preferences: async () => defaultAnalyticsPreferences(),
  }, async provider => provider === 'claude' ? accounts : []);
  t.after(() => analytics.dispose());
  analytics.open();
  assert.equal(creations.length, 0);
  assert.equal(readers, 0);
  enabled = true;
  analytics.open({ provider: 'claude', accountId: 'acct_work' });
  assert.deepEqual(creations, [[analyticsViewType, 'AgentDeck: Usage Analytics', -1, { retainContextWhenHidden: false }]]);
  assert.deepEqual(opened.panel.webview.options, { enableScripts: true, localResourceRoots: ['extension/media/analytics'] });
  assert.match(opened.panel.webview.html, /default-src 'none'; script-src https:\/\/fixture\.invalid; style-src https:\/\/fixture\.invalid;/);
  assert.equal(pending.length, 0);

  opened.receive({ type: 'analytics:ready', force: true });
  assert.equal(opened.posted.length, 0);
  opened.receive({ type: 'analytics:ready' });
  assert.deepEqual(opened.posted[0].snapshots, { claude: snapshot });
  assert.equal(opened.posted[0].activeAccountId, 'all');
  opened.receive({ type: 'analytics:selectTab', tab: '30d' });
  assert.deepEqual(opened.posted.at(-1), { type: 'analytics:navigate', tab: '30d' });
  opened.receive({ type: 'analytics:selectTab', tab: 'export' });
  assert.equal(opened.posted.at(-1).tab, '30d');
  await setImmediate();
  assert.deepEqual(opened.posted.find(message => message.type === 'analytics:accounts'),
    { type: 'analytics:accounts', provider: 'claude', accounts, activeAccountId: 'acct_work' });
  assert.deepEqual(pending.map(pass => pass.provider), ['claude']);
  const beforeSelection = opened.posted.length;
  opened.receive({ type: 'analytics:selectAccount', provider: 'claude', accountId: 'acct_unknown' });
  opened.receive({ type: 'analytics:selectAccount', provider: 'codex', accountId: 'acct_work' });
  assert.equal(opened.posted.length, beforeSelection);
  opened.receive({ type: 'analytics:selectAccount', provider: 'claude', accountId: 'acct_personal' });
  assert.deepEqual(opened.posted.at(-1), { type: 'analytics:navigate', provider: 'claude', accountId: 'acct_personal' });
  assert.equal(pending.length, 1);

  analytics.open({ provider: 'claude' });
  assert.equal(opened.panel.reveals, 1);
  assert.equal(readers, 1);
  await analytics.deserializeWebviewPanel(duplicate.panel, {});
  assert.equal(duplicate.panel.disposed, true);

  opened.setVisible(false);
  assert.deepEqual(cancelled, ['claude']);
  const messageCount = opened.posted.length;
  pending[0].resolve(snapshot);
  await setImmediate();
  assert.equal(opened.posted.length, messageCount);
  opened.setVisible(true);
  await setImmediate();
  assert.equal(pending.length, 2);
  opened.panel.dispose();
  pending[1].resolve(snapshot);
  await setImmediate();
  assert.deepEqual(cancelled, ['claude', 'claude']);
  assert.equal(reader.disposed, true);
});

test('Explorer calendar renders 24 hours and drills through loaded daily and monthly usage without RPC', t => {
  const opened = panelFixture();
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 }, window: { createWebviewPanel: () => opened.panel },
  });
  const analytics = new AnalyticsPanel('extension', () => true, () => ({ dispose() {} }));
  t.after(() => analytics.dispose());
  analytics.open({ tab: 'allTime' });

  const { window } = new JSDOM(opened.panel.webview.html, { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => window.close());
  const requests = [];
  window.acquireVsCodeApi = () => ({ postMessage: message => requests.push({ ...message }), setState() {} });
  window.eval(readFileSync(join(__dirname, '../media/analytics/analytics.js'), 'utf8'));

  const day = new Date().toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  const usage = { ...emptyUsageBucket(), inputTokens: 10, outputTokens: 3, totalTokens: 13,
    cacheReadTokens: 5, pricedTokens: 13, costUsd: 0.02, byModel: { 'fixture-model': { tokens: 13,
      turns: 1, costUsd: 0.02, effort: 'high' } } };
  const snapshot = { provider: 'codex', capabilities: { tokens: true }, buckets: { [`${day}T08`]: usage } };
  const send = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  send({ type: 'analytics:init', activeProvider: 'codex', activeAccountId: 'all', activeTab: 'today',
    snapshots: { codex: snapshot }, accountsByProvider: { codex: [], claude: [], antigravity: [] },
    preferences: { ...defaultAnalyticsPreferences(), timeZone: 'UTC' } });

  const { document } = window;
  assert.equal(document.querySelectorAll('.kpi-strip > div').length, 4);
  assert.equal(document.querySelectorAll('.chart-bar').length, 24);
  assert.match(document.querySelector('[data-focus-id="chart-08:00"]').title, /Fresh input 5, Cache read 5/);
  send({ type: 'analytics:navigate', tab: '30d' });
  assert.equal(document.querySelectorAll('.chart-bar').length, 30);
  const dayButton = document.querySelector(`[data-focus-id="chart-${day}"]`);
  dayButton.focus();
  dayButton.click();
  assert.equal(document.querySelectorAll('.chart-bar').length, 54);
  assert.equal(document.activeElement, dayButton);
  assert.equal(dayButton.getAttribute('aria-pressed'), 'true');

  send({ type: 'analytics:navigate', tab: 'allTime' });
  document.querySelector(`[data-focus-id="chart-${month}"]`).click();
  document.querySelector(`[data-focus-id="chart-${day}"]`).click();
  assert.match(document.getElementById('analytics-view').textContent, /Monthly usage.*Daily usage.*Hourly usage/);
  assert.deepEqual(requests, [{ type: 'analytics:ready' }]);
  const allTime = document.getElementById('view-tabs-allTime');
  allTime.focus();
  allTime.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home', cancelable: true }));
  assert.equal(document.activeElement.id, 'view-tabs-today');
  assert.deepEqual(requests.at(-1), { type: 'analytics:selectTab', tab: 'today' });

  send({ type: 'analytics:navigate', provider: 'codex', accountId: 'acct_work' });
  send({ type: 'analytics:quotaHistory', provider: 'codex', accountId: 'acct_work', outcome: { status: 'available',
    samples: [{ kind: 'secondary', durationMinutes: 10080, observedAt: Date.now(), resetsAt: Date.now() + 60_000, usedPercent: 42 }] } });
  send({ type: 'analytics:quotaHistory', provider: 'codex', accountId: 'all', outcome: { status: 'unreadable' } });
  send({ type: 'analytics:weeklyValue', provider: 'codex', accountId: 'acct_work',
    outcome: { provider: 'codex', status: 'unavailable', reason: 'unverified-account' } });
  assert.match(document.querySelector('[data-patch-key="quota-history"] summary').textContent, /Weekly.*42/);
  assert.match(document.querySelector('[data-patch-key="weekly-value"]').textContent, /requires token usage verified/);
  send({ type: 'analytics:preferences', preferences: { ...defaultAnalyticsPreferences(), timeZone: 'UTC',
    showWeeklyEquivalentValue: false } });
  assert.equal(document.querySelector('[data-patch-key="weekly-value"]'), null);
});

test('Explorer discards late quota evidence when switching saved accounts or hiding the editor', async t => {
  const opened = panelFixture();
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 }, window: { createWebviewPanel: () => opened.panel },
  });
  const snapshot = { provider: 'codex', capabilities: { tokens: true } };
  const accounts = [{ accountId: 'acct_work', label: 'Work' }, { accountId: 'acct_personal', label: 'Personal' }];
  const reads = [];
  const weekly = [];
  const analytics = new AnalyticsPanel('extension', () => true, () => ({ snapshot: () => snapshot, dispose() {} }),
    { preferences: async () => ({ ...defaultAnalyticsPreferences(), autoRefreshExplorer: false }) }, async () => accounts, {
      historyFor: (provider, accountId) => new Promise(resolve => reads.push({ provider, accountId, resolve })),
      weeklyFor: (current, accountId) => new Promise(resolve => weekly.push({ provider: current.provider, accountId, resolve })),
    });
  t.after(() => analytics.dispose());
  analytics.open({ provider: 'codex', accountId: 'acct_work', tab: 'allTime' });
  opened.receive({ type: 'analytics:ready' });
  await setImmediate();
  assert.deepEqual(reads.map(read => read.accountId), ['acct_work']);
  assert.ok(weekly.length > 0 && weekly.every(read => read.accountId === 'acct_work'));

  opened.receive({ type: 'analytics:selectAccount', provider: 'codex', accountId: 'acct_personal' });
  reads[0].resolve([]);
  for (const read of weekly.filter(read => read.accountId === 'acct_work')) {
    read.resolve({ status: 'unavailable', provider: 'codex', reason: 'unverified-account' });
  }
  await setImmediate();
  assert.equal(opened.posted.some(message => message.type === 'analytics:quotaHistory' || message.type === 'analytics:weeklyValue'), false);

  reads[1].resolve([]);
  await setImmediate();
  assert.deepEqual(opened.posted.at(-1), { type: 'analytics:quotaHistory', provider: 'codex', accountId: 'acct_personal',
    outcome: { status: 'available', samples: [] } });
  opened.setVisible(false);
  weekly.at(-1).resolve({ status: 'unavailable', provider: 'codex', reason: 'unverified-account' });
  await setImmediate();
  assert.equal(opened.posted.some(message => message.type === 'analytics:weeklyValue'), false);
});
