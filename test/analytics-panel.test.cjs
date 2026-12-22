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
  const analytics = new AnalyticsPanel('extension', () => enabled, {
    createReader: () => { readers++; return reader; },
    state: { preferences: async () => defaultAnalyticsPreferences() },
    readAccounts: async provider => provider === 'claude' ? accounts : [],
  });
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
  opened.receive({ type: 'analytics:selectTab', tab: 'sessions' });
  assert.deepEqual(opened.posted.at(-1), { type: 'analytics:navigate', tab: 'sessions' });
  opened.receive({ type: 'analytics:selectTab', tab: 'export' });
  assert.equal(opened.posted.at(-1).tab, 'export');
  opened.receive({ type: 'analytics:selectTab', tab: 'unknown' });
  assert.equal(opened.posted.at(-1).tab, 'export');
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

function explorerFixture(t, setup) {
  const opened = panelFixture();
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 }, window: { createWebviewPanel: () => opened.panel },
  });
  const analytics = new AnalyticsPanel('extension', () => true, { createReader: () => ({ dispose() {} }) });
  t.after(() => analytics.dispose());
  analytics.open();

  const { window } = new JSDOM(opened.panel.webview.html, { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => window.close());
  const requests = [];
  window.acquireVsCodeApi = () => ({ postMessage: message => requests.push(structuredClone(message)), setState() {} });
  setup?.(window);
  window.eval(readFileSync(join(__dirname, '../media/analytics/analytics.js'), 'utf8'));
  return { window, requests, send: data => window.dispatchEvent(new window.MessageEvent('message', { data })) };
}

test('Explorer separates the active login and viewed account, expires readings and never switches credentials', t => {
  const { window, requests, send } = explorerFixture(t);
  const { document } = window;
  const now = Date.now();
  const accounts = ['Work', 'Home'].map((label, index) => ({
    accountId: 'acct_' + label, label, provider: 'antigravity', isActive: index === 0,
    weeklyReadings: index === 0 ? ['gemini', 'claude-gpt'].map((pool, n) => ({
      pool, usedPercent: 42, observedAt: now - n * 3600000, resetsAt: now + 3600000,
    })) : [],
  }));
  send({ type: 'analytics:init', activeProvider: 'antigravity', activeAccountId: 'acct_Home', activeTab: 'today',
    snapshots: {}, accountsByProvider: { antigravity: accounts },
    preferences: { ...defaultAnalyticsPreferences(), timeZone: 'UTC', displayCurrency: 'EUR', autoRefreshExplorer: false } });
  const button = id => document.querySelector('#accounts [data-focus-id="acct_' + id + '"]');
  assert.match(button('Work').textContent, /Active login.*42% used.*stale/);
  assert.match(button('Home').textContent, /unavailable.*Viewing/);
  assert.match(document.querySelector('#account-scope').textContent, /all sessions/);
  assert.match(document.querySelector('#analytics-utilities').textContent, /UTC.*EUR.*off/);
  button('Work').click();
  assert.deepEqual(requests.at(-1), { type: 'analytics:selectAccount', provider: 'antigravity', accountId: 'acct_Work' });
  send({ type: 'analytics:accounts', provider: 'antigravity', activeAccountId: 'acct_Work',
    accounts: accounts.map(account => ({ ...account, isActive: !account.isActive })) });
  assert.match(button('Home').textContent, /Active login/);
  assert.doesNotMatch(button('Work').textContent, /Active login/);
});

test('Claude Today applies the unrounded five percent cutoff and All Time facts survive disabled badges', t => {
  const { window, send } = explorerFixture(t);
  const day = new Date().toISOString().slice(0, 10);
  const usage = { ...emptyUsageBucket(), inputTokens: 10000, totalTokens: 10000, turns: 2,
    byModel: Object.fromEntries([['under', 499], ['exact', 500], ['rest', 9001]].map(([model, tokens]) =>
      [model, { tokens, turns: 1, costUsd: 0 }])) };
  const preferences = { ...defaultAnalyticsPreferences(), timeZone: 'UTC', enableAchievements: false, showInsights: true };
  send({ type: 'analytics:init', activeProvider: 'claude', activeAccountId: 'all', activeTab: 'today',
    snapshots: { claude: { provider: 'claude', capabilities: { tokens: true }, buckets: { [day + 'T09']: usage } } },
    accountsByProvider: { claude: [] }, preferences });
  const view = window.document.querySelector('#analytics-view');
  const attr = view.querySelector('[data-patch-key="insights-today-attr"]');
  assert.match(attr.textContent, /exact: 5%/);
  assert.doesNotMatch(attr.textContent, /under/);
  assert.match(view.textContent, /Weekly Pace.*Unavailable/);
  send({ type: 'analytics:preferences', preferences: { ...preferences, showEfficiency: false, showInsights: false } });
  assert.doesNotMatch(view.textContent, /Usage Attribution|Efficiency & Cache/);
  send({ type: 'analytics:navigate', tab: 'allTime' });
  assert.match(view.textContent, /Longest streak 1 day.*Rolling 7-day peak/);
});

test('Export and Settings share backup controls, enforce section choices and keep ledger writes explicit', t => {
  const { window, requests, send } = explorerFixture(t);
  const { document } = window;
  send({ type: 'analytics:init', activeProvider: 'codex', activeAccountId: 'all', activeTab: 'export',
    snapshots: { codex: { provider: 'codex', capabilities: { tokens: true }, buckets: {} } },
    accountsByProvider: { codex: [] }, preferences: defaultAnalyticsPreferences() });
  const get = id => document.querySelector('[data-focus-id="' + id + '"]');
  const change = (id, value) => {
    const select = get(id);
    select.value = value;
    select.dispatchEvent(new window.Event('change'));
  };
  change('export-scale', 'linear');
  get('export-generate').click();
  assert.equal(requests.at(-1).options.scale, 'linear');
  const requestId = requests.at(-1).requestId;
  assert.ok(requestId > 0);
  change('export-kind', 'share-card');
  send({ type: 'analytics:exportPreview', requestId, previewId: 'f'.repeat(32), format: 'svg-heatmap',
    content: '<svg/>', dataRevision: 1, pricingRevision: 1 });
  assert.equal(get('export-save').disabled, true);
  for (const section of ['tokens', 'cost', 'coverage']) get('export-section-' + section).click();
  assert.equal(get('export-generate').disabled, true);
  get('export-section-cost').click();
  get('export-generate').click();
  assert.deepEqual(requests.at(-1).options.sections, ['cost']);
  const preview = { importSealId: 'a'.repeat(32), ambiguousOverlaps: 1, skippedForeignAccountCells: 3,
    addedCells: 2, updatedCells: 1, skippedDuplicates: 0 };
  send({ type: 'analytics:importPreview', preview });
  assert.match(document.body.textContent, /3 foreign or unmatched owners skipped/);
  change('export-overlap-policy', 'combine');
  send({ type: 'analytics:importPreview', preview: { ...preview, importSealId: 'c'.repeat(32) } });
  assert.equal(get('export-overlap-policy').value, 'keep-higher');
  [...document.querySelectorAll('button')].find(item => item.textContent === 'Cancel import').click();
  assert.equal(requests.at(-1).type, 'analytics:cancelImport');
  assert.equal(get('export-portable-commit'), null);
  const projectKey = 'git:' + 'b'.repeat(24);
  send({ type: 'analytics:crossProjects', projects: [{ projectKey, label: 'Fixture', ledgerEnabled: false }] });
  for (const tab of ['export', 'settings']) {
    send({ type: 'analytics:navigate', tab });
    get('export-portable-overall').click();
    assert.deepEqual(requests.at(-1), { type: 'analytics:exportBackup', scope: 'overall' });
    const button = text => [...document.querySelectorAll('button')].find(item => item.textContent === text);
    assert.ok(button('Sync .agentdeck/usage.json').disabled);
    button('Enable ledger').click();
    assert.deepEqual(requests.at(-1), { type: 'analytics:setProjectLedger', projectKey, enabled: true });
    get('export-portable-import').click();
    assert.equal(requests.at(-1).type, 'analytics:previewImportBackup');
  }
  send({ type: 'analytics:crossProjects', projects: [{ projectKey, label: 'Fixture', ledgerEnabled: true }] });
  const disable = [...document.querySelectorAll('button')].find(item => item.textContent === 'Disable ledger');
  disable.click();
  assert.deepEqual(requests.at(-1), { type: 'analytics:setProjectLedger', projectKey, enabled: false });
});

test('Explorer rolls the local date without new source requests and identifies partial Codex evidence', t => {
  let tick;
  let now = Date.parse('2026-05-01T23:59:55Z');
  const { window, requests, send } = explorerFixture(t, browser => {
    browser.Date.now = () => now;
    browser.setInterval = fn => { tick = fn; return 1; };
  });
  const usage = { ...emptyUsageBucket(), inputTokens: 42, totalTokens: 42, turns: 1 };
  const { document } = window;
  send({ type: 'analytics:init', activeProvider: 'codex', activeAccountId: 'all', activeTab: 'today',
    snapshots: { codex: { provider: 'codex', capabilities: { tokens: true }, buckets: { '2026-05-01T23': usage } } },
    accountsByProvider: { codex: [] }, preferences: { ...defaultAnalyticsPreferences(), timeZone: 'UTC' } });
  send({ type: 'analytics:progress', provider: 'codex', progress: { state: 'indexing', filesCompleted: 1, filesTotal: 3 } });
  assert.match(document.querySelector('#status').textContent, /Indexed subtotal.*1 of 3/);
  const view = document.querySelector('#analytics-view');
  assert.match(view.textContent, /2026-05-01.*Incomplete pricing/);
  send({ type: 'analytics:quotaHistory', provider: 'codex', accountId: 'all', outcome: { status: 'available',
    samples: [{ durationMinutes: 300, kind: 'primary', observedAt: now, resetsAt: now + 600000, usedPercent: 31 }] } });
  assert.match(view.textContent, /Current limits.*31% used/);
  now += 30000;
  tick();
  assert.match(view.textContent, /2026-05-02.*No indexed tokens/);
  assert.deepEqual(requests.map(request => request.type), ['analytics:ready']);
});

test('Explorer calendar renders 24 hours and drills through loaded daily and monthly usage without RPC', t => {
  const { window, requests, send } = explorerFixture(t);
  const day = new Date().toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  const usage = { ...emptyUsageBucket(), inputTokens: 10, outputTokens: 3, totalTokens: 13,
    cacheReadTokens: 5, pricedTokens: 13, costUsd: 0.02, byModel: { 'fixture-model': { tokens: 13,
      turns: 1, costUsd: 0.02, effort: 'high' } } };
  const snapshot = { provider: 'codex', capabilities: { tokens: true }, buckets: { [`${day}T08`]: usage } };
  send({ type: 'analytics:init', activeProvider: 'codex', activeAccountId: 'all', activeTab: 'today',
    snapshots: { codex: snapshot }, accountsByProvider: { codex: [], claude: [], antigravity: [] },
    preferences: { ...defaultAnalyticsPreferences(), timeZone: 'UTC' } });

  const { document } = window;
  assert.equal(document.querySelectorAll('.kpi-strip > div').length, 4);
  assert.equal(document.querySelectorAll('.chart-bar').length, 24);
  assert.match(document.querySelector('[data-focus-id="chart-08:00"]').title, /Fresh input 5, Cache read 5/);
  send({ type: 'analytics:navigate', tab: '7d' });
  assert.equal(document.querySelectorAll('.chart-bar').length, 7);
  document.querySelectorAll('.chart-bar')[6].click();
  assert.equal(document.querySelectorAll('.chart-bar').length, 31);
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

test('Copilot trends keep credential series, units and reset evidence independent', t => {
  const { window, send } = explorerFixture(t);
  const now = new Date();
  const latest = { observedAt: now.toISOString(), resetsAt: null, used: null, limit: null, usedPercent: 70,
    unit: 'credits', resetDate: '2027-01-01' };
  const earlier = { ...latest, observedAt: new Date(now.getTime() - 12 * 86400000).toISOString(),
    unit: 'requests', used: 25, limit: 50, usedPercent: 50 };
  send({ type: 'analytics:init', activeProvider: 'copilot', activeAccountId: 'all', activeTab: 'today',
    snapshots: { copilot: { provider: 'copilot', capabilities: { tokens: false, sessions: true, quotaHistory: true },
      quotaHistory: { kind: 'copilot-premium', series: [[earlier], [latest]] } } },
    accountsByProvider: {}, preferences: { ...defaultAnalyticsPreferences(), timeZone: 'UTC' } });
  const view = window.document.getElementById('analytics-view');
  assert.equal(view.querySelectorAll('meter').length, 1);
  assert.match(view.textContent, /Series 2.*credits.*2027-01-01/);
  assert.doesNotMatch(view.textContent, /requests|tokens|API-equivalent/i);
  send({ type: 'analytics:navigate', tab: '30d' });
  assert.equal(view.querySelectorAll('meter').length, 2);
  assert.match(view.textContent, /Series 1.*requests.*Series 2.*credits/);
  send({ type: 'analytics:navigate', tab: 'allTime' });
  assert.equal(view.querySelectorAll('meter').length, 2);
});

test('Compare waits for preferences and drops superseded weekly reads', async () => {
  const { AnalyticsEvidenceLoader } = require('../dist/extension/analytics-evidence-loader');
  const pending = [];
  const posted = [];
  const session = { provider: 'compare', preferences: { showWeeklyEquivalentValue: true },
    reader: { snapshot: provider => provider === 'claude' ? { provider, capabilities: { tokens: true } } : undefined } };
  const loader = new AnalyticsEvidenceLoader({ isVisible: () => true, post: (_, message) => posted.push(message) },
    async () => [], { weeklyFor: (snapshot, account) => {
      assert.equal(snapshot.provider, 'claude');
      assert.equal(account, 'all');
      return new Promise(resolve => pending.push(resolve));
    } });
  loader.loadComparison(session);
  assert.equal(pending.length, 0);
  session.preferencesLoaded = true;
  loader.loadComparison(session);
  session.preferences.showWeeklyEquivalentValue = false;
  loader.loadComparison(session);
  assert.equal(pending.length, 1);
  pending.shift()({ status: 'unreadable' });
  await setImmediate();
  assert.deepEqual(posted, []);
  session.preferences.showWeeklyEquivalentValue = true;
  loader.loadComparison(session);
  loader.loadWeeklyValue(session);
  pending.shift()({ status: 'unreadable' });
  await setImmediate();
  assert.deepEqual(posted, [{ type: 'analytics:comparisonWeek', provider: 'claude', outcome: { status: 'unreadable' } }]);
  loader.loadComparison(session);
  session.provider = 'claude';
  pending.shift()({ status: 'unreadable' });
  await setImmediate();
  assert.equal(posted.length, 1);
});

test('Compare renders weekly evidence by provider and withholds unsupported and unverified values', t => {
  const { window, send } = explorerFixture(t);
  const buckets = { '2026-03-16T01': { ...emptyUsageBucket(), totalTokens: 10 } };
  const snapshots = Object.fromEntries(['claude', 'antigravity'].map(provider =>
    [provider, { provider, buckets, capabilities: { tokens: true } }]));
  snapshots.cursor = { provider: 'cursor', capabilities: { tokens: false }, activity: { turns: 2, sessions: 1 } };
  send({ type: 'analytics:init', activeProvider: 'compare', activeAccountId: 'all', activeTab: 'allTime',
    snapshots, accountsByProvider: {}, preferences: { ...defaultAnalyticsPreferences(), timeZone: 'UTC' } });
  send({ type: 'analytics:comparisonWeek', provider: 'claude',
    outcome: { provider: 'claude', status: 'unavailable', reason: 'unverified-account' } });
  send({ type: 'analytics:comparisonWeek', provider: 'antigravity', outcome: {
    provider: 'antigravity', status: 'available', scope: 'home', periods: ['gemini', 'claude-gpt'].map(pool => ({
      pool, startsAt: '2026-03-16T00:00:00Z', endsAt: '2026-03-23T00:00:00Z', alignment: 'monday-utc',
      boundaryApproximate: true, allowance: { status: 'overage-excluded' },
      usedCost: { usd: 1, totalTokens: 20, pricedTokens: 10, pricingCoverage: 0.5 },
    })),
  } });
  const content = provider => window.document.querySelector(`[data-patch-key="compare-card-${provider}"]`).textContent;
  assert.match(content('claude'), /requires token usage verified/);
  assert.match(content('antigravity'), /Gemini/);
  assert.match(content('antigravity'), /Claude and GPT/);
  assert.match(content('antigravity'), /Saturated pool excluded/);
  assert.doesNotMatch(content('cursor'), /Weekly API-equivalent/);
});

test('Explorer Sessions filters, sorts, and pages indexed metadata while preserving search focus', t => {
  const { window, requests, send } = explorerFixture(t);
  const { document } = window;
  const now = Date.now();
  const row = (index, ageMs, options = {}) => {
    const { role = 'root', parentSessionKey, model = 'fixture-model', project = 'App', tokens = index + 10 } = options;
    const active = new Date(now - ageMs).toISOString();
    return { sessionKey: index.toString(16).padStart(12, '0').padEnd(64, '0'), role, parentSessionKey,
      startedAt: active, lastActiveAt: active, usage: { ...emptyUsageBucket(), totalTokens: tokens, turns: 1,
        byModel: { [model]: { tokens, turns: 1, costUsd: 0, effort: 'high' } },
        byProjectHandle: { fixture: { label: project, turns: 1, tokens, costUsd: 0 } } } };
  };
  const parent = row(0, 60_000);
  const child = row(1, 0, { parentSessionKey: parent.sessionKey, role: 'subagent', model: 'review-model' });
  const older = row(2, 14 * 86400_000, { model: 'review-model', project: 'Archive', tokens: 1000 });
  const rows = [child, parent, older, ...Array.from({ length: 49 }, (_, index) => row(index + 3, 120_000 + index))];
  const snapshots = { codex: { provider: 'codex', capabilities: { tokens: true, sessions: true }, sessionRows: rows },
    claude: { provider: 'claude', capabilities: { tokens: true, sessions: true },
      sessionRows: [{ ...parent, sessionKey: 'a'.repeat(32) }] },
    cursor: { provider: 'cursor', capabilities: { tokens: false, sessions: true }, activity: { sessions: 3 } } };
  send({ type: 'analytics:init', activeProvider: 'codex', activeAccountId: 'all', activeTab: 'sessions',
    snapshots, accountsByProvider: { codex: [], claude: [], antigravity: [] },
    preferences: { ...defaultAnalyticsPreferences(), compactNumbers: false, timeZone: 'UTC' } });

  const visibleRows = () => [...document.querySelectorAll('.sessions-table tbody tr')];
  assert.equal(visibleRows().length, 50);
  assert.equal(visibleRows()[0].querySelector('code').title, parent.sessionKey);
  assert.equal(visibleRows()[1].querySelector('code').title, child.sessionKey);
  assert.match(visibleRows()[1].textContent, /Subagent.*review-model.*high/);
  document.querySelector('[data-focus-id="sessions-Next"]').click();
  assert.equal(visibleRows().length, 1);

  const filter = (name, value) => {
    const select = document.querySelector(`[data-focus-id="session-${name}"]`);
    select.value = value;
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  filter('Model', 'review-model');
  assert.equal(visibleRows().length, 1);
  filter('Period', '30d');
  assert.equal(visibleRows().length, 2);
  filter('Sort by', 'tokens');
  assert.equal(visibleRows()[0].querySelector('code').title, older.sessionKey);
  const search = document.querySelector('[data-focus-id="session-search"]');
  search.focus();
  search.value = 'archive';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(document.activeElement, search);
  assert.equal(visibleRows().length, 1);
  assert.equal(visibleRows()[0].querySelector('code').title, older.sessionKey);
  search.value = 'missing';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.match(document.getElementById('analytics-view').textContent, /No sessions match/);
  assert.deepEqual(requests, [{ type: 'analytics:ready' }]);

  send({ type: 'analytics:navigate', provider: 'cursor', accountId: 'all' });
  assert.equal(document.getElementById('view-tabs-today').hidden, true);
  assert.match(document.getElementById('analytics-view').textContent, /3 sessions across retained hook events/);
  send({ type: 'analytics:navigate', provider: 'codex', accountId: 'all' });
  assert.equal(document.querySelector('[data-focus-id="session-search"]').value, '');
  assert.equal(document.querySelector('.session-open'), null);
  send({ type: 'analytics:navigate', provider: 'claude', accountId: 'all' });
  document.querySelector('.session-open').click();
  assert.deepEqual(requests.at(-1), { type: 'analytics:openConversation', provider: 'claude', sessionKey: 'a'.repeat(32) });
  [...document.querySelectorAll('.session-open')].find(button => button.textContent === 'Resume in terminal').click();
  assert.deepEqual(requests.at(-1), { type: 'analytics:resumeSession', provider: 'claude', sessionKey: 'a'.repeat(32), target: 'cli' });
});

test('Projects renders calendar scales and chart modes and filters identical labels by opaque handle', t => {
  const { window, requests, send } = explorerFixture(t);
  const { document } = window;
  const first = 'a'.repeat(64);
  const second = 'b'.repeat(64);
  const now = Date.now();
  const day = offset => new Date(now - offset * 86400_000).toISOString().slice(0, 10);
  const project = (tokens, label) => ({ label, tokens, turns: 2, pricedTokens: tokens, costUsd: tokens / 10 });
  const usage = byProjectHandle => ({ ...emptyUsageBucket(), byProjectHandle });
  const snapshots = { claude: { provider: 'claude', capabilities: { tokens: true, projects: true }, buckets: {
    [`${day(0)}T12`]: usage({ [first]: project(12, 'App'), [second]: project(19, 'App') }),
    [`${day(55)}T12`]: usage({ [first]: project(8, 'App') }),
  } } };
  send({ type: 'analytics:init', activeProvider: 'claude', activeAccountId: 'all', activeTab: 'projects', snapshots,
    accountsByProvider: { codex: [], claude: [], antigravity: [] },
    preferences: { ...defaultAnalyticsPreferences(), compactNumbers: false, timeZone: 'UTC' } });
  const pick = (control, value) => {
    const select = document.querySelector(`[data-focus-id="project-${control}"]`);
    select.value = value;
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const columns = () => document.querySelectorAll('.project-heatmap thead th').length - 1;
  const summaries = () => [...document.querySelectorAll('.projects-split > section:last-child tbody tr')];
  assert.equal(columns(), 30);
  assert.equal(summaries().length, 2);
  assert.equal(document.querySelector(`[value="${first}"]`).textContent, 'App · aaaaaaa');
  pick('range', '90');
  assert.equal(columns(), 90);
  pick('scale', 'week');
  assert.ok(columns() >= 13 && columns() <= 14);
  pick('scale', 'month');
  assert.ok(columns() >= 3 && columns() <= 4);
  pick('filter', first);
  assert.equal(summaries().length, 1);
  assert.equal(summaries()[0].cells[2].textContent, '20');
  pick('chart', 'bars');
  assert.ok(document.querySelector('.project-stacks [aria-label*="12 tokens"]'));
  pick('chart', 'area');
  assert.equal(document.querySelectorAll('.project-area polygon').length, 1);
  const geometry = document.querySelector('.project-area polygon').getAttribute('points');
  pick('scale', 'day');
  assert.notEqual(document.querySelector('.project-area polygon').getAttribute('points'), geometry);
  pick('grouping', 'folder');
  assert.deepEqual(requests, [{ type: 'analytics:ready' },
    { type: 'analytics:patchPreferences', patch: { projectGrouping: 'folder' } }]);
});

test('Claude project grouping saves through shared preferences and rehydrates without scanning source logs', async t => {
  const opened = panelFixture();
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 }, window: { createWebviewPanel: () => opened.panel },
  });
  let preferences = { ...defaultAnalyticsPreferences(), autoRefreshExplorer: false };
  let snapshot = { provider: 'claude', capabilities: { tokens: true, projects: true }, updatedAt: '2026-03-01T00:00:00Z' };
  const saved = [];
  let hydrations = 0;
  let scans = 0;
  const reader = {
    snapshot: () => snapshot,
    invalidate: () => { snapshot = undefined; },
    hydrate: async () => {
      hydrations++;
      snapshot = { provider: 'claude', capabilities: { tokens: true, projects: true }, updatedAt: '2026-03-02T00:00:00Z' };
      return snapshot;
    },
    refresh: async () => { scans++; },
    cancel() {}, dispose() {},
  };
  const analytics = new AnalyticsPanel('extension', () => true, {
    createReader: () => reader,
    state: {
      preferences: async () => preferences,
      updatePreferences: async patch => {
        saved.push(patch);
        preferences = { ...preferences, ...patch, autoRefreshExplorer: true };
        return preferences;
      },
    },
    readAccounts: async () => [],
    evidence: { historyFor: async () => [], weeklyFor: async () => undefined },
  });
  t.after(() => analytics.dispose());
  analytics.open({ provider: 'claude', tab: 'projects' });
  opened.receive({ type: 'analytics:ready' });
  await setImmediate();
  opened.receive({ type: 'analytics:patchPreferences', patch: { projectGrouping: 'flat', enableContentAnalysis: true } });
  opened.receive({ type: 'analytics:patchPreferences', patch: { projectGrouping: 'folder' } });
  await setImmediate();
  assert.deepEqual(saved, [{ projectGrouping: 'folder' }]);
  assert.equal(hydrations, 1);
  assert.equal(scans, 0);
  assert.equal(opened.posted.findLast(message => message.type === 'analytics:preferences').preferences.projectGrouping, 'folder');
  assert.equal(opened.posted.findLast(message => message.type === 'analytics:snapshot').snapshot.updatedAt, '2026-03-02T00:00:00Z');
});

test('Claude excerpts require a visible ranked turn and expire on navigation', async t => {
  const opened = panelFixture();
  const shown = [];
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 }, window: { createWebviewPanel: () => opened.panel,
      showInformationMessage: (_, options) => shown.push(options.detail) },
  });
  const sessionKey = 'a'.repeat(32);
  const claudeTurns = Array.from({ length: 9 }, (_, i) => ({ sessionKey, turnKey: String(i).repeat(32),
    observedAt: new Date().toISOString(), costUsd: i + 1, tokens: 10, pricedTokens: 10 }));
  const snapshot = { provider: 'claude', capabilities: { tokens: true }, buckets: {}, claudeTurns };
  const pending = [];
  const analytics = new AnalyticsPanel('extension', () => true, {
    createReader: () => ({ snapshot: provider => provider === 'claude' ? snapshot : undefined,
      hydrate: async () => snapshot, dispose() {} }),
    state: { preferences: async () => ({ ...defaultAnalyticsPreferences(), showCostliestTurns: true, autoRefreshExplorer: false }) },
    readAccounts: async () => [],
    evidence: { historyFor: async () => [], weeklyFor: async () => undefined },
    snippets: { turnSnippet: (key, turn, signal) => new Promise(resolve => pending.push({ key, turn, signal, resolve })) },
  });
  t.after(() => analytics.dispose());
  analytics.open({ provider: 'claude' });
  opened.receive({ type: 'analytics:ready' });
  await setImmediate();
  const request = { type: 'analytics:showTurnSnippet', sessionKey, turnKey: claudeTurns[8].turnKey };
  opened.receive(request);
  opened.receive({ type: 'analytics:selectTab', tab: 'insights' });
  opened.receive({ ...request, turnKey: claudeTurns[0].turnKey });
  assert.equal(pending.length, 0);
  opened.receive(request);
  assert.equal(pending.length, 1);
  opened.receive({ type: 'analytics:selectTab', tab: 'sessions' });
  opened.receive({ type: 'analytics:selectTab', tab: 'insights' });
  assert.equal(pending[0].signal.aborted, true);
  pending[0].resolve('stale');
  opened.receive(request);
  pending[1].resolve('redacted excerpt');
  await setImmediate();
  assert.deepEqual(shown, ['redacted excerpt']);
  assert.doesNotMatch(JSON.stringify(opened.posted), /redacted excerpt/);
});

test('Explorer authorizes conversation requests only for a current indexed Claude row on Sessions', async t => {
  const opened = panelFixture();
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 }, window: { createWebviewPanel: () => opened.panel },
  });
  const sessionKey = 'a'.repeat(32);
  const snapshot = { provider: 'claude', capabilities: { sessions: true }, sessionRows: [{ sessionKey }] };
  const accepted = [];
  const resumed = [];
  const analytics = new AnalyticsPanel('extension', () => true, {
    createReader: () => ({ snapshot: () => snapshot, dispose() {} }),
    state: { preferences: async () => ({ ...defaultAnalyticsPreferences(), autoRefreshExplorer: false }) },
    readAccounts: async () => [],
    evidence: { historyFor: async () => [], weeklyFor: async () => undefined },
    conversations: {
      open: async (key, permitted) => { accepted.push({ key, permitted }); return 'opened'; },
      cancel() {}, dispose() {},
    },
    resumes: {
      open: async (key, target, permitted) => { resumed.push({ key, target, permitted }); },
      cancel() {},
    },
  });
  t.after(() => analytics.dispose());
  analytics.open({ provider: 'claude' });
  opened.receive({ type: 'analytics:ready' });
  const request = { type: 'analytics:openConversation', provider: 'claude', sessionKey };
  const resume = { type: 'analytics:resumeSession', provider: 'claude', sessionKey, target: 'extension' };
  opened.receive(request);
  opened.receive(resume);
  opened.receive({ type: 'analytics:selectTab', tab: 'sessions' });
  opened.receive({ ...request, sessionKey: 'f'.repeat(32) });
  opened.receive({ ...request, provider: 'codex', sessionKey: 'b'.repeat(64) });
  opened.receive(request);
  opened.receive({ ...resume, sessionKey: 'b'.repeat(32) });
  opened.receive(resume);
  assert.deepEqual(accepted.map(entry => entry.key), [sessionKey]);
  assert.deepEqual(resumed.map(({ key, target }) => ({ key, target })), [{ key: sessionKey, target: 'extension' }]);
  assert.equal(accepted[0].permitted(), true);
  opened.receive({ type: 'analytics:selectTab', tab: 'today' });
  assert.equal(accepted[0].permitted(), false);
  assert.equal(resumed[0].permitted(), false);
  await setImmediate();
  assert.equal(opened.posted.some(message => JSON.stringify(message).includes('Private prompt')), false);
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
  const analytics = new AnalyticsPanel('extension', () => true, {
    createReader: () => ({ snapshot: () => snapshot, dispose() {} }),
    state: { preferences: async () => ({ ...defaultAnalyticsPreferences(), autoRefreshExplorer: false }) },
    readAccounts: async () => accounts,
    evidence: {
      historyFor: (provider, accountId) => new Promise(resolve => reads.push({ provider, accountId, resolve })),
      weeklyFor: (current, accountId) => new Promise(resolve => weekly.push({ provider: current.provider, accountId, resolve })),
    },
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
