const assert = require('node:assert/strict');
const { setImmediate } = require('node:timers/promises');
const { test } = require('node:test');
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
