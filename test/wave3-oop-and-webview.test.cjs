const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { cp, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');
const { emptyUsageBucket } = require('../dist/shared/analytics-buckets');
const {
  ProviderInsightsRegistry,
  buildProviderInsights,
  createDefaultProviderInsightsRegistry,
} = require('../dist/shared/analytics-insights');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences');
const { ExportRendererRegistry, SvgArtifactExporter } = require('../dist/runtime/analytics/exporter');
const { eventually, tempDirectory } = require('./helpers/fixture.cjs');
const { EventEmitter, loadExtensionModule, webviewFixture } = require('./helpers/vscode.cjs');

async function loadWebviewModules(t, html = '<!doctype html><html><body></body></html>') {
  const { window } = new JSDOM(html, { pretendToBeVisual: true });
  const { document } = window;
  const globals = { window, document };
  for (const name of [
    'Element', 'HTMLElement', 'HTMLButtonElement', 'HTMLDetailsElement', 'HTMLFieldSetElement',
    'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTimeElement', 'MessageEvent', 'Option', 'Text',
  ]) {
    globals[name] = window[name];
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
  const directory = await tempDirectory(t, 'AgentDeck Wave3 DOM ');
  await cp(join(__dirname, '../media/modules'), directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  return {
    window,
    document,
    importModule: rel => import(pathToFileURL(join(directory, rel)).href),
  };
}

function panelFixture() {
  const disposal = new EventEmitter();
  const messages = new EventEmitter();
  const viewState = new EventEmitter();
  const posted = [];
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
      postMessage: message => { posted.push(message); return Promise.resolve(true); },
    },
  };
  return { panel, posted, receive: request => messages.fire(request) };
}

test('ExportRendererRegistry dispatches custom export renderers polymorphically', () => {
  const registry = new ExportRendererRegistry().register('svg:share-card', {
    format: 'svg-card',
    extension: 'svg',
    render: ({ theme, snapshots }) => `<svg data-theme="${theme}" data-count="${snapshots.length}"/>`,
  });
  const exporter = new SvgArtifactExporter(() => Date.parse('2026-04-02T00:00:00Z'), registry);
  const preview = exporter.preview({
    snapshots: [{
      provider: 'codex',
      capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    }],
    options: {
      scope: 'provider',
      provider: 'codex',
      kind: 'share-card',
      format: 'svg',
      period: '30d',
      theme: 'dark',
    },
    preferences: defaultAnalyticsPreferences(),
    dataRevision: 2,
    pricingRevision: 1,
  });

  assert.equal(preview.format, 'svg-card');
  assert.equal(preview.content, '<svg data-theme="dark" data-count="1"/>');
  assert.match(preview.suggestedFileName, /\.svg$/);
});

test('ProviderInsightsRegistry dispatches registered provider builders and falls back cleanly', () => {
  const custom = new ProviderInsightsRegistry().register({
    provider: 'codex',
    build: ({ period, timeZone }) => ({
      provider: 'codex',
      period,
      timeZone,
      rules: [{
        id: 'custom-rule',
        rule: 'custom',
        title: 'Custom Codex Rule',
        category: 'model-routing',
        severity: 'info',
        summary: 'Injected via registry',
        evidence: { sample: 1 },
      }],
    }),
  });
  const snapshot = {
    provider: 'codex',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets: { '2026-04-01T10:00': { ...emptyUsageBucket(), totalTokens: 1_000, outputTokens: 200, turns: 1 } },
  };
  const options = { period: '30d', timeZone: 'UTC', now: Date.parse('2026-04-02T00:00:00Z') };
  const report = buildProviderInsights(snapshot, options, custom);
  assert.equal(report.rules.length, 1);
  assert.equal(report.rules[0].id, 'custom-rule');

  const defaults = createDefaultProviderInsightsRegistry();
  assert.deepEqual(
    buildProviderInsights(snapshot, options, defaults),
    buildProviderInsights(snapshot, options),
  );
});

test('AnalyticsPanel accepts structured AnalyticsPanelDependencies without positional undefineds', async t => {
  const opened = panelFixture();
  const visibilityEvents = [];
  let disposedReader = false;
  const reader = {
    snapshot: () => undefined,
    hydrate: async () => undefined,
    refresh: async provider => ({
      provider,
      capabilities: { tokens: true, costs: true, sessions: true, projects: false, content: false, branches: false, quotaHistory: false },
    }),
    invalidate: () => undefined,
    cancel: () => undefined,
    dispose: () => { disposedReader = true; },
  };
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 },
    window: { createWebviewPanel: () => opened.panel },
  });
  const panel = new AnalyticsPanel('extension', () => true, {
    createReader: () => reader,
    state: {
      preferences: async () => defaultAnalyticsPreferences(),
      updatePreferences: async () => defaultAnalyticsPreferences(),
    },
    readAccounts: async () => [],
    onVisibilityChange: visible => visibilityEvents.push(visible),
  });
  t.after(() => panel.dispose());

  panel.open({ provider: 'codex' });
  opened.receive({ type: 'analytics:ready' });
  assert.equal(opened.posted[0].type, 'analytics:init');
  assert.deepEqual(visibilityEvents, [true]);

  panel.dispose();
  assert.equal(opened.panel.disposed, true);
  assert.equal(disposedReader, true);
});

test('Explorer Compare -> Projects renders myUsage vs wholeProjectCost and exports project files through host', async t => {
  const opened = panelFixture();
  const projectKey = 'git:' + 'a'.repeat(24);
  const ownerAccountKey = 'codex:' + 'b'.repeat(24);
  const saveDialogs = [];
  const exportedProjects = [];
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 },
    Uri: { file: fsPath => ({ fsPath }), joinPath: (...parts) => parts.join('/') },
    window: {
      createWebviewPanel: () => opened.panel,
      showSaveDialog: async opts => {
        saveDialogs.push(opts);
        return { fsPath: '/tmp/project-export.json' };
      },
      showInformationMessage: () => undefined,
      showWarningMessage: () => undefined,
    },
  });
  const analytics = new AnalyticsPanel('extension', () => true, {
    createReader: () => ({
      snapshot: () => undefined,
      hydrate: async () => undefined,
      refresh: async provider => ({ provider, capabilities: { tokens: false, costs: false, sessions: false, projects: false, content: false, branches: false, quotaHistory: false } }),
      invalidate: () => undefined,
      cancel: () => undefined,
      dispose() {},
    }),
    state: {
      preferences: async () => defaultAnalyticsPreferences(),
      updatePreferences: async () => defaultAnalyticsPreferences(),
    },
    readAccounts: async () => [],
    ownership: { resolveMyAccountKeys: async () => new Set([ownerAccountKey]) },
    archiveStore: {
      originId: async () => '1111111111111111',
      loadImported: async () => ({ entries: [], bucketFallbacks: [{
        projectKey, projectLabel: 'AgentDeck', ownerAccountKey, originId: '1111111111111111',
        provider: 'codex', utcBucket: '2026-03-20T10', model: 'gpt-5', turns: 1, sessions: 1,
        inputTokens: 700, outputTokens: 300, cacheReadTokens: 0, totalTokens: 1000, pricedTokens: 1000, costUsd: 0.02,
      }] }),
      exportProject: async (project, entries, outPath) => {
        exportedProjects.push({ project, outPath, count: entries.length });
        return { bytesWritten: 128, bundle: { entries } };
      },
      clearPendingSeals: () => undefined,
    },
  });
  t.after(() => analytics.dispose());
  analytics.open();
  opened.receive({ type: 'analytics:ready' });
  // Switch host session to Compare while session.tab stays on default ('today').
  opened.receive({ type: 'analytics:selectProvider', provider: 'compare' });

  const { window } = new JSDOM(opened.panel.webview.html, { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => window.close());
  const requests = [];
  window.acquireVsCodeApi = () => ({ postMessage: message => requests.push(structuredClone(message)), setState() {} });
  window.eval(readFileSync(join(__dirname, '../media/analytics/analytics.js'), 'utf8'));
  const send = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  const { document } = window;

  const day = new Date().toISOString().slice(0, 10);
  send({
    type: 'analytics:init',
    activeProvider: 'compare',
    activeAccountId: 'all',
    activeTab: 'today',
    snapshots: {
      codex: {
        provider: 'codex',
        capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
        buckets: {
          [`${day}T12`]: {
            ...emptyUsageBucket(),
            totalTokens: 12_500,
            pricedTokens: 12_500,
            costUsd: 1.75,
            turns: 4,
            byModel: { 'gpt-5': { tokens: 12_500, turns: 4, costUsd: 1.75 } },
          },
        },
      },
    },
    accountsByProvider: { codex: [], claude: [], antigravity: [] },
    preferences: { ...defaultAnalyticsPreferences(), timeZone: 'UTC' },
  });
  send({
    type: 'analytics:crossProjects',
    projects: [{
      projectKey,
      label: 'AgentDeck',
      myUsage: {
        combined: { processedTokens: 50_000, turns: 12, activeDays: 3, providersPresent: ['codex', 'claude'] },
        byProvider: {
          codex: { processedTokens: 30_000, turns: 7, costUsd: 2.5 },
          claude: { processedTokens: 20_000, turns: 5, costUsd: 3.25 },
        },
      },
      wholeProjectCost: {
        combinedEstimatedCostUsd: 42.1,
        accountCount: 3,
        providersPresent: ['codex', 'claude'],
      },
    }],
  });

  const view = document.getElementById('analytics-view');
  assert.match(view.textContent, /Providers are never summed into a single USD or quota total/);
  view.querySelector('[data-focus-id="compare-open-codex"]').click();
  assert.deepEqual(requests.at(-1), { type: 'analytics:selectProvider', provider: 'codex' });
  view.querySelector('[data-focus-id="compare-open-export"]').click();
  assert.deepEqual(requests.at(-1), { type: 'analytics:selectTab', tab: 'export' });

  view.querySelector('[data-focus-id="compare-section-projects"]').click();
  assert.match(view.textContent, /Cross-Provider Git Projects/);
  assert.match(view.textContent, /AgentDeck/);
  assert.match(view.textContent, /3 account\(s\) · estimate, not a bill/);
  assert.match(view.textContent, /never exposes per-teammate breakdowns/);
  assert.equal(view.querySelectorAll('tbody tr').length, 2);

  view.querySelector(`[data-focus-id="compare-export-project-${projectKey}"]`).click();
  const exportRequest = requests.at(-1);
  assert.deepEqual(exportRequest, { type: 'analytics:exportBackup', scope: 'project', projectKey });

  await analytics.exportPortableBackup('project');
  await analytics.exportPortableBackup('project', 'folder:Removed');
  assert.equal(saveDialogs.length, 0);

  // Route the exact Compare -> Projects export request through AnalyticsPanel.receive() while session.tab === 'today'.
  opened.receive(exportRequest);
  await eventually(() => exportedProjects.length === 1, { message: 'Compare project backup was not written.' });
  assert.equal(saveDialogs.length, 1, 'Compare mode must allow analytics:exportBackup even when session.tab is today');
  assert.equal(exportedProjects.length, 1);
  assert.deepEqual(exportedProjects[0].project, { projectKey, label: 'AgentDeck' });
});

test('AccountPanel drives provider-specific control visibility from ACCOUNT_PROVIDER_UI', async t => {
  const { Dashboard } = loadExtensionModule(t, 'dashboard');
  const dashboard = new Dashboard('https://fixture.invalid/extension', () => [], {
    chatTitles: { enabled: true, maskEmails: true },
  });
  t.after(() => dashboard.dispose());
  const { view } = webviewFixture();
  dashboard.resolveWebviewView(view);

  const { document, importModule } = await loadWebviewModules(t, view.webview.html);
  const { AccountPanel, ACCOUNT_PROVIDER_UI } = await importModule('webview/accounts.js');
  const posted = [];
  const panel = new AccountPanel(message => posted.push(message), () => undefined);
  panel.open();

  const clickProvider = id => document.querySelector(`#account-providers button[data-provider="${id}"]`).click();
  const assertMatchesCapabilities = id => {
    const caps = ACCOUNT_PROVIDER_UI[id];
    assert.equal(document.getElementById('sign-in-codex').hidden, !caps.supportsCodexOAuth);
    assert.equal(document.getElementById('sign-in-antigravity').hidden, !caps.supportsAntigravitySignIn);
    assert.equal(document.getElementById('import-legacy').hidden, !caps.supportsLegacyImport);
    assert.equal(document.getElementById('codex-desktop-restart-control').hidden, !caps.supportsCodexPolicyFields);
    assert.equal(document.getElementById('codex-token-refresh-control').hidden, !caps.supportsCodexPolicyFields);
    assert.equal(document.getElementById('account-backup-controls').hidden, !caps.supportsBackups);
    assert.equal(document.getElementById('auto-switch').hidden, !caps.supportsAutoSwitch);
  };

  clickProvider('claude');
  assertMatchesCapabilities('claude');
  clickProvider('antigravity');
  assertMatchesCapabilities('antigravity');
  clickProvider('codex');
  assertMatchesCapabilities('codex');
  assert.ok(posted.some(message => message.type === 'accounts:read' && message.provider === 'antigravity'));
});

test('ByokAdvicePanel stays off by default and dispatches sealed advice actions', async t => {
  const { document, importModule } = await loadWebviewModules(t);
  const { ByokAdvicePanel } = await importModule('webview/analytics/byok-advice-panel.js');
  const actions = [];
  const panel = new ByokAdvicePanel(action => actions.push(action));
  const prefs = defaultAnalyticsPreferences();
  const host = document.createElement('div');
  document.body.append(host);

  const rerender = (currentPrefs = prefs) => {
    host.replaceChildren(panel.render('codex', currentPrefs, () => rerender(currentPrefs)));
  };
  rerender();
  assert.match(host.textContent, /Off by Default/);

  const enabledCheckbox = host.querySelector('[data-focus-id="advice-enabled"]');
  enabledCheckbox.checked = true;
  enabledCheckbox.onchange({ currentTarget: enabledCheckbox });
  assert.deepEqual(actions.at(-1), { type: 'analytics:patchPreferences', patch: { advice: { enabled: true } } });

  const enabledPrefs = { ...prefs, advice: { ...prefs.advice, enabled: true } };
  panel.setState(true, { entries: [], appliedCount: 0, helpfulCount: 0, snoozedIds: [] });
  panel.setPreview({
    provider: 'codex',
    sealId: 'seal-42',
    endpoint: 'https://api.example.invalid/v1/messages',
    bodyJson: '{"aggregates":true}',
    sha256: 'deadbeef',
    metricCount: 4,
    includesPromptSamples: false,
  });
  rerender(enabledPrefs);
  assert.match(host.textContent, /SHA-256: deadbeef/);
  assert.match(host.textContent, /Inspect exact sealed UTF-8 request body/);
  host.querySelector('[data-focus-id="advice-send"]').click();
  assert.deepEqual(actions.at(-1), { type: 'analytics:sendAdvice', sealId: 'seal-42' });
});

test('DashboardController imports cleanly without acquireVsCodeApi and ActivityViewController.dispose clears its interval', async t => {
  const { Dashboard } = loadExtensionModule(t, 'dashboard');
  const dashboard = new Dashboard('https://fixture.invalid/extension', () => [], {
    chatTitles: { enabled: true, maskEmails: true },
  });
  t.after(() => dashboard.dispose());
  const { view } = webviewFixture();
  dashboard.resolveWebviewView(view);

  const { window, importModule } = await loadWebviewModules(t, view.webview.html);
  // Import DashboardController with no acquireVsCodeApi global defined — must NOT auto-boot or throw.
  const { DashboardController } = await importModule('webview/dashboard.js');
  assert.equal(typeof DashboardController, 'function');

  // Verify ActivityViewController starts its 1-second interval only when active and clears it on dispose().
  const cleared = [];
  const origSetInterval = window.setInterval.bind(window);
  const origClearInterval = window.clearInterval.bind(window);
  window.setInterval = (fn, ms) => origSetInterval(fn, ms);
  window.clearInterval = id => {
    cleared.push(id);
    origClearInterval(id);
  };
  const { ActivityViewController } = await importModule('webview/activity.js');
  const { DashboardState } = await importModule('webview/state.js');
  const state = new DashboardState({ getState: () => undefined, setState: () => undefined }, () => undefined);
  const activity = new ActivityViewController(() => undefined, state, () => undefined);
  const nowIso = new Date().toISOString();
  activity.handle({
    type: 'live:update',
    activeCount: 1,
    rows: [{
      provider: 'codex',
      sessionId: 'sess-wave3-1',
      startedAt: nowIso,
      turnStartedAt: nowIso,
      status: 'active',
      source: 'rollout',
      last: { kind: 'agent.active', sourceEvent: 'TurnStarted', occurredAt: nowIso },
      dismissibleAt: Infinity,
    }],
    tree: [{ key: 'codex:sess-wave3-1', children: [] }],
  });
  activity.dispose();
  assert.equal(cleared.length, 1);
  // Second dispose is a safe no-op.
  activity.dispose();
  assert.equal(cleared.length, 1);
});
