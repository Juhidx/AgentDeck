const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { cp, mkdir, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { setImmediate } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences');
const { emptyUsageBucket } = require('../dist/shared/analytics-buckets');
const { parseWebviewMessage } = require('../dist/shared/rpc');
const { UsageAnalyticsCoordinator } = require('../dist/runtime/analytics/coordinator');
const { UsageAnalyticsRegistry } = require('../dist/runtime/analytics/registry');
const { SvgArtifactExporter } = require('../dist/runtime/analytics/exporter');
const { MilestoneEvaluator } = require('../dist/runtime/analytics/milestones');
const { AnalyticsArchiveStore } = require('../dist/runtime/analytics/portable-archive');
const { AdviceOrchestrator } = require('../dist/runtime/analytics/advice');
const { eventually, tempDirectory } = require('./helpers/fixture.cjs');
const { loadExtensionModule, webviewFixture } = require('./helpers/vscode.cjs');

function panelFixture() {
  const disposals = [];
  const messages = [];
  const states = [];
  const posted = [];
  let reveals = 0;
  const panel = {
    visible: true,
    viewColumn: -1,
    webview: {
      cspSource: 'https://fixture.invalid',
      options: {},
      html: '',
      asWebviewUri: uri => `https://fixture.invalid/${uri}`,
      onDidReceiveMessage: listener => {
        messages.push(listener);
        return { dispose() {} };
      },
      postMessage: async message => {
        posted.push(structuredClone(message));
        return true;
      },
    },
    onDidDispose: listener => {
      disposals.push(listener);
      return { dispose() {} };
    },
    onDidChangeViewState: listener => {
      states.push(listener);
      return { dispose() {} };
    },
    reveal: () => { reveals++; },
    dispose: () => { for (const fn of disposals) fn(); },
  };
  return {
    panel,
    posted,
    reveals: () => reveals,
    receive: message => { for (const fn of messages) fn(message); },
    setVisible: visible => {
      panel.visible = visible;
      for (const fn of states) fn({ webviewPanel: panel });
    },
  };
}

function sampleSnapshot(provider, tokens = 12_000_000, dayOffsets = [0, 1, 2, 3, 4, 5, 6]) {
  const buckets = {};
  const base = Date.UTC(2026, 2, 20, 12, 0, 0);
  const perDay = Math.round(tokens / dayOffsets.length);
  for (const offset of dayOffsets) {
    const key = new Date(base - offset * 86_400_000).toISOString().slice(0, 13);
    buckets[key] = {
      ...emptyUsageBucket(),
      turns: 4,
      sessions: 1,
      inputTokens: Math.round(perDay * 0.6),
      outputTokens: Math.round(perDay * 0.4),
      cacheReadTokens: 0,
      totalTokens: perDay,
      pricedTokens: perDay,
      costUsd: 2.5,
      byModel: {
        'gpt-5.3-codex': { tokens: Math.round(perDay * 0.5), turns: 2, costUsd: 1.25 },
        'gpt-5.1-codex': { tokens: Math.round(perDay * 0.3), turns: 1, costUsd: 0.75 },
        'o4-mini': { tokens: Math.round(perDay * 0.2), turns: 1, costUsd: 0.5 },
      },
    };
  }
  return {
    provider,
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets,
    sessionRows: [],
  };
}

test('Wave 8 C3: unchanged refresh preserves snapshot identity, session.revision, and sealed BYOK/Export previews', async t => {
  let tokenCount = 5_000;
  const registry = new UsageAnalyticsRegistry([{
    provider: 'codex',
    cached: async () => sampleSnapshot('codex', tokenCount, [0]),
    refresh: async () => sampleSnapshot('codex', tokenCount, [0]),
  }]);
  const coordinator = new UsageAnalyticsCoordinator(registry);
  t.after(() => coordinator.dispose());

  const first = await coordinator.refresh('codex');
  const second = await coordinator.refresh('codex');
  assert.equal(second, first, 'unchanged refresh must return the exact same snapshot reference');

  tokenCount = 9_000;
  const third = await coordinator.refresh('codex');
  assert.notEqual(third, first, 'changed data must produce a new snapshot reference');

  // Verify AnalyticsPanel keeps session.revision stable across unchanged refreshes, preserving sealed export & BYOK previews.
  const opened = panelFixture();
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 },
    window: { createWebviewPanel: () => opened.panel },
  });
  let currentTokens = 5_000;
  const exporter = new SvgArtifactExporter(() => Date.UTC(2026, 2, 20, 12, 0, 0));
  const advice = new AdviceOrchestrator(
    {
      get: async () => 'sk-test-key',
      set: async () => undefined,
      delete: async () => undefined,
    },
    async () => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ recommendations: [{ id: 'r1', category: 'workflow', title: 'OK', summary: 'Keep going', estimatedMonthlySavingsUsd: 1 }] }) } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  );
  const panelRegistry = new UsageAnalyticsRegistry([{
    provider: 'codex',
    cached: async () => sampleSnapshot('codex', currentTokens, [0]),
    refresh: async () => sampleSnapshot('codex', currentTokens, [0]),
  }]);
  const panelCoordinator = new UsageAnalyticsCoordinator(panelRegistry);
  const prefs = {
    ...defaultAnalyticsPreferences(),
    autoRefreshExplorer: true,
    advice: { ...defaultAnalyticsPreferences().advice, enabled: true, endpoint: 'openai', model: 'gpt-4o-mini' },
  };
  const analytics = new AnalyticsPanel('extension', () => true, {
    createReader: () => panelCoordinator,
    state: { preferences: async () => prefs, updatePreferences: async () => prefs },
    readAccounts: async () => [],
    evidence: { historyFor: async () => [], weeklyFor: async () => undefined },
    exporter,
    advice,
  });
  t.after(() => analytics.dispose());

  analytics.open({ provider: 'codex', tab: 'export' });
  opened.receive({ type: 'analytics:ready' });
  await eventually(() => opened.posted.some(m => m.type === 'analytics:snapshot'));

  const initialSnapshots = opened.posted.filter(m => m.type === 'analytics:snapshot');
  assert.equal(initialSnapshots.length, 1);
  const rev1 = initialSnapshots[0].dataRevision;

  // Create a sealed export preview at rev1.
  opened.receive({
    type: 'analytics:previewExport',
    kind: 'markdown',
    options: { kind: 'summary-table', format: 'md', provider: 'codex', period: '30d' },
  });
  const previewMsg = opened.posted.findLast(m => m.type === 'analytics:exportPreview');
  assert.ok(previewMsg);
  assert.equal(previewMsg.dataRevision, rev1);

  // Also create a sealed BYOK advice preview at rev1.
  opened.receive({ type: 'analytics:selectTab', tab: 'insights' });
  opened.receive({ type: 'analytics:prepareAdvice', provider: 'codex', mode: 'advice', includePromptSamples: false });
  const advicePreview = opened.posted.findLast(m => m.type === 'analytics:advicePreview');
  assert.ok(advicePreview);

  // Trigger another refresh with unchanged data -> no extra analytics:snapshot, revision stays rev1, export & advice seals remain valid!
  opened.receive({ type: 'analytics:refresh' });
  await setImmediate();
  await setImmediate();
  assert.equal(opened.posted.filter(m => m.type === 'analytics:snapshot').length, 1);
  assert.ok(exporter.getSealed(previewMsg.previewId, rev1, previewMsg.pricingRevision));
  opened.receive({ type: 'analytics:sendAdvice', sealId: advicePreview.sealId });
  await eventually(() => opened.posted.some(m => m.type === 'analytics:adviceResult' && m.sealId === advicePreview.sealId));
  assert.equal(opened.posted.findLast(m => m.type === 'analytics:adviceResult').status, 'ok');

  // Mutate underlying data and refresh -> new snapshot posted, revision bumps, old seal becomes stale.
  currentTokens = 15_000;
  opened.receive({ type: 'analytics:refresh' });
  await eventually(() => opened.posted.filter(m => m.type === 'analytics:snapshot').length === 2);
  const rev2 = opened.posted.filter(m => m.type === 'analytics:snapshot')[1].dataRevision;
  assert.equal(rev2, rev1 + 1);
  assert.equal(exporter.getSealed(previewMsg.previewId, rev2, previewMsg.pricingRevision), undefined);
});

test('Wave 8 C7: QuotaCard conversation switcher updates live card header and preview after DOM patch()', async t => {
  const { Dashboard } = loadExtensionModule(t, 'dashboard');
  const dashboard = new Dashboard('https://fixture.invalid/extension', () => [], {
    chatTitles: { enabled: true, maskEmails: true },
  });
  const { view } = webviewFixture();
  dashboard.resolveWebviewView(view);
  const { window } = new JSDOM(view.webview.html, { pretendToBeVisual: true });
  const { document } = window;
  let state;
  const globals = {
    window,
    document,
    acquireVsCodeApi: () => ({
      postMessage: message => { assert.deepEqual(parseWebviewMessage(message), message); },
      getState: () => state,
      setState: next => { state = structuredClone(next); },
    }),
  };
  for (const name of ['AbortController', 'Element', 'HTMLElement', 'HTMLButtonElement', 'HTMLDetailsElement',
    'HTMLFieldSetElement', 'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTimeElement',
    'MessageEvent', 'Option', 'Text']) {
    globals[name] = window[name];
  }
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => {
    window.close();
    dashboard.dispose();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const dir = await tempDirectory(t, 'AgentDeck Wave8 C7 ');
  await cp(join(__dirname, '../media/modules'), dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  await import(pathToFileURL(join(dir, 'dashboard.js')).href);

  const send = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  const now = new Date();
  const observedAt = now.toISOString();
  const resetsAt = new Date(now.getTime() + 3600_000).toISOString();
  const conv1 = {
    sessionId: 'conv-1',
    observedAt,
    usedTokens: 40_000,
    capacityTokens: 200_000,
    usedPercent: 20,
    model: 'gemini-3-pro',
  };
  const conv2 = {
    sessionId: 'conv-2',
    observedAt,
    usedTokens: 150_000,
    capacityTokens: 200_000,
    usedPercent: 75,
    model: 'claude-opus-4-6',
  };
  const profileMsg = tick => ({
    type: 'quotas:profile',
    snapshot: {
      provider: 'antigravity',
      status: 'available',
      source: 'cli',
      observedAt,
      windows: [{ kind: 'primary', pool: 'gemini', usedPercent: 10 + tick, durationMinutes: 300, resetsAt }],
      context: { active: conv1, conversations: [conv1, conv2] },
    },
  });

  // Render initial card, then patch it a second time so the select's onchange handler comes from the 2nd template!
  send(profileMsg(0));
  const initialCard = document.querySelector('#antigravity-cards .quota-card');
  assert.ok(initialCard);
  send(profileMsg(5));
  assert.equal(document.querySelector('#antigravity-cards .quota-card'), initialCard, 'patch() preserves live card node');

  const select = initialCard.querySelector('select[data-focus-id="context:antigravity"]');
  assert.ok(select);
  select.value = 'conv-2';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));

  const headerModel = initialCard.querySelector('[data-patch-key="header-model"]');
  assert.match(headerModel.textContent, /claude-opus-4-6/u);
  const preview = initialCard.querySelector('[data-patch-key="preview-context"] .quota-context-collapsed');
  assert.ok(preview);
  assert.match(preview.title, /claude-opus-4-6/u);
  assert.match(preview.title, /75%/u);
});

test('Wave 8 C8: Compare mutations, open({ tab: export }) leaving Compare, maintenance serialization, virtual workspaces, and GitHub publish checks', async t => {
  const root = await tempDirectory(t, 'AgentDeck Wave8 C8 ');

  // 1. Compare reloads on handleMutation & patchPreferences, clears stale snapshots on clearAllDerived, and open({ tab: 'export' }) switches off Compare.
  const opened = panelFixture();
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 },
    window: { createWebviewPanel: () => opened.panel },
  });
  let codexSnap = sampleSnapshot('codex', 10_000, [0]);
  let claudeSnap = sampleSnapshot('claude', 20_000, [0]);
  let hydrateCalls = 0;
  let prefs = { ...defaultAnalyticsPreferences(), autoRefreshExplorer: false };
  const archive = new AnalyticsArchiveStore(join(root, 'archive'));
  const analytics = new AnalyticsPanel('extension', () => true, {
    createReader: () => ({
      snapshot: p => (p === 'codex' ? codexSnap : p === 'claude' ? claudeSnap : undefined),
      hydrate: async p => {
        hydrateCalls++;
        if (p === 'codex') return codexSnap;
        if (p === 'claude') return claudeSnap;
        return undefined;
      },
      refresh: async () => undefined,
      invalidate: p => {
        if (p === 'codex') codexSnap = undefined;
        if (p === 'claude') claudeSnap = undefined;
      },
      cancel() {},
      dispose() {},
    }),
    state: {
      preferences: async () => prefs,
      updatePreferences: async patch => {
        prefs = { ...prefs, ...patch };
        return prefs;
      },
    },
    readAccounts: async () => [],
    evidence: { historyFor: async () => [], weeklyFor: async () => undefined },
    archiveStore: archive,
    ownership: { resolveMyAccountKeys: async () => new Set() },
    workspaceRoots: () => [],
  });
  t.after(() => analytics.dispose());

  analytics.open({ provider: 'codex', tab: 'today' });
  opened.receive({ type: 'analytics:ready' });
  await setImmediate();
  opened.receive({ type: 'analytics:selectProvider', provider: 'compare' });
  await setImmediate();

  // handleMutation clearing all derived data must post analytics:compare with empty providers!
  const compareCountBefore = opened.posted.filter(m => m.type === 'analytics:compare').length;
  analytics.handleMutation({ providers: ['codex', 'claude', 'antigravity'] });
  await eventually(() => opened.posted.filter(m => m.type === 'analytics:compare').length > compareCountBefore);
  const clearedCompare = opened.posted.findLast(m => m.type === 'analytics:compare');
  assert.deepEqual(clearedCompare.compare.providers, []);
  assert.ok(hydrateCalls >= 3);

  // Verify Explorer webview clears stale snapshots on empty analytics:compare!
  const { window } = new JSDOM(opened.panel.webview.html, { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => window.close());
  window.acquireVsCodeApi = () => ({ postMessage() {}, setState() {} });
  window.eval(readFileSync(join(__dirname, '../media/analytics/analytics.js'), 'utf8'));
  const sendWebview = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  sendWebview({
    type: 'analytics:init',
    activeProvider: 'compare',
    activeAccountId: 'all',
    activeTab: 'today',
    snapshots: { codex: sampleSnapshot('codex', 1000, [0]), claude: sampleSnapshot('claude', 1000, [0]) },
    accountsByProvider: { codex: [], claude: [], antigravity: [] },
    preferences: prefs,
  });
  assert.equal(window.document.querySelectorAll('.compare-card').length, 2);
  sendWebview({ type: 'analytics:compare', compare: { providers: [] } });
  assert.equal(window.document.querySelectorAll('.compare-card').length, 0);

  // open({ tab: 'export' }) while panel is on Compare must switch away from Compare and navigate to Export!
  codexSnap = sampleSnapshot('codex', 10_000, [0]);
  analytics.open({ tab: 'export' });
  const navMessages = opened.posted.filter(m => m.type === 'analytics:navigate').slice(-2);
  assert.equal(navMessages[0].provider, 'codex');
  assert.equal(navMessages[1].tab, 'export');

  // 2. AnalyticsMaintenanceController serializes concurrent rebuildIndex(), disposes cancel listener, and catches secret/inventory errors.
  const { AnalyticsMaintenanceController } = loadExtensionModule(t, 'analytics-maintenance', {
    ProgressLocation: { Notification: 15 },
    window: {},
  });
  let running = 0;
  let maxConcurrent = 0;
  let firstRelease;
  let cancelDisposed = 0;
  const ui = {
    showQuickPick: async items => items[0],
    showWarningMessage: async (_msg, _opts, confirm) => confirm,
    showInformationMessage: async () => undefined,
    withProgress: async (_opts, task) => task({}, {
      onCancellationRequested: () => ({ dispose: () => { cancelDisposed++; } }),
    }),
  };
  let callIndex = 0;
  const controller = new AnalyticsMaintenanceController(
    () => true,
    () => ({
      get: () => ({
        refresh: async ({ signal }) => {
          const id = ++callIndex;
          running++;
          maxConcurrent = Math.max(maxConcurrent, running);
          try {
            if (id === 1) {
              await new Promise(resolve => {
                firstRelease = resolve;
                signal.addEventListener('abort', () => setTimeout(resolve, 15), { once: true });
              });
              signal.throwIfAborted();
            }
            return sampleSnapshot('codex', 1000, [0]);
          } finally {
            running--;
          }
        },
      }),
      dispose() {},
    }),
    {
      inventory: async () => { throw new Error('disk failure'); },
      clear: async () => 0,
    },
    { refreshLiteLlm: async () => ({ entryCount: 0 }) },
    () => undefined,
    ui,
    { delete: async () => { throw new Error('keychain locked'); } },
  );
  t.after(() => controller.dispose());

  const rebuild1 = controller.rebuildIndex('codex', { notify: true });
  await eventually(() => Boolean(firstRelease));
  const rebuild2 = controller.rebuildIndex('codex', { notify: true });
  const [res1, res2] = await Promise.all([rebuild1, rebuild2]);
  assert.equal(maxConcurrent, 1, 'concurrent rebuilds must not overlap');
  assert.equal(res1.changed, false);
  assert.equal(res2.changed, true);
  assert.equal(cancelDisposed, 2, 'onCancellationRequested disposable must be disposed in finally');

  const keyClearRes = await controller.clearDerivedData('clearByokKey');
  assert.equal(keyClearRes.level, 'warn');
  assert.equal(keyClearRes.changed, false);

  const invErrRes = await controller.clearDerivedData('all');
  assert.equal(invErrRes.level, 'warn');
  assert.equal(invErrRes.changed, false);

  // 3. AnalyticsExportArchiveController filters non-file virtual workspace folders and swaps workspaceProjectPaths atomically.
  const localRepo = join(root, 'local-repo');
  await mkdir(localRepo, { recursive: true });
  const resolvedRoots = [];
  let releaseResolve;
  const { AnalyticsExportArchiveController } = loadExtensionModule(t, 'analytics-panel-actions', {
    workspace: {
      workspaceFolders: [
        { uri: { scheme: 'vscode-vfs', fsPath: '/virtual/repo' } },
        { uri: { scheme: 'file', fsPath: localRepo } },
      ],
    },
    window: {
      showOpenDialog: async () => { throw new Error('should not prompt when cached workspace root exists'); },
      showWarningMessage: async (_msg, _opts, confirm) => confirm,
    },
  });
  const postedActions = [];
  const fakeSession = {
    provider: 'compare',
    tab: 'today',
    ready: true,
    revision: 1,
    pricingRevision: 1,
    preferences: defaultAnalyticsPreferences(),
  };
  let resolveCount = 0;
  const exportController = new AnalyticsExportArchiveController(
    {
      isEnabled: () => true,
      currentSession: () => fakeSession,
      isVisible: () => true,
      post: (_s, msg) => postedActions.push(msg),
      snapshot: () => undefined,
      collectLoadedSnapshots: () => [],
      collectSnapshotsWithHydration: async () => [],
      showExportTab: () => undefined,
      loadInventory: () => undefined,
    },
    new SvgArtifactExporter(),
    new MilestoneEvaluator(join(root, 'ms')),
    { publish: async () => ({ status: 'cancelled', message: 'cancelled' }) },
    new AnalyticsArchiveStore(join(root, 'arch2')),
    { resolveMyAccountKeys: async () => new Set() },
    undefined,
    {
      resolve: async dirPath => {
        resolvedRoots.push(dirPath);
        resolveCount++;
        if (resolveCount === 2) {
          await new Promise(resolve => { releaseResolve = resolve; });
        }
        return { projectKey: 'folder:local-repo', label: 'local-repo', isGit: false };
      },
    },
  );
  // First cross-project load populates workspaceProjectPaths (only the file:// folder, never vscode-vfs).
  exportController.loadCrossProjects(fakeSession);
  await eventually(() => postedActions.some(m => m.type === 'analytics:crossProjects'));
  assert.deepEqual(resolvedRoots, [localRepo]);

  // Second cross-project load pauses mid-resolution; concurrent syncProjectLedger must STILL find localRepo without prompting!
  exportController.loadCrossProjects(fakeSession);
  await eventually(() => Boolean(releaseResolve));
  const syncPromise = exportController.syncProjectLedger(fakeSession, 'folder:local-repo');
  releaseResolve();
  await syncPromise;
  assert.ok(postedActions.some(m => m.type === 'analytics:feedback' && m.level === 'info'));

  // 4. GitHubHeatmapPublisher distinguishes 404 from 500 on GET /contents and enforces beforeUpload() after confirmation.
  const { GitHubHeatmapPublisher } = loadExtensionModule(t, 'github-publish', {});
  const exporter = new SvgArtifactExporter(() => Date.UTC(2026, 2, 20, 14, 0, 0));
  const sealed = exporter.preview({
    snapshots: [sampleSnapshot('codex', 5000, [0])],
    options: { provider: 'codex', period: '30d', kind: 'summary-table', format: 'md' },
    preferences: defaultAnalyticsPreferences(),
    dataRevision: 1,
    pricingRevision: 1,
  });

  // 4a. Non-404 (500) on GET /contents aborts before PUT.
  let putAttempted = false;
  const errPublisher = new GitHubHeatmapPublisher({
    getSession: async () => ({ accessToken: 'ghp_test' }),
    confirm: async () => true,
    fetch: async (url, init) => {
      if (init?.method === 'PUT') putAttempted = true;
      if (String(url).includes('/contents/')) return new Response('Server Error', { status: 500 });
      return new Response(JSON.stringify({ private: false }), { status: 200 });
    },
  });
  const errResult = await errPublisher.publish(sealed, { repo: 'octocat/profile', branch: 'main', path: 'metrics.md' });
  assert.equal(errResult.status, 'error');
  assert.equal(putAttempted, false);

  // 4b. 404 on GET /contents proceeds to PUT without sha.
  let newFileBody;
  const newFilePublisher = new GitHubHeatmapPublisher({
    getSession: async () => ({ accessToken: 'ghp_test' }),
    confirm: async () => true,
    fetch: async (url, init) => {
      if (init?.method === 'PUT') {
        newFileBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ content: { html_url: 'https://github.com/octocat/profile/blob/main/metrics.md' } }), { status: 201 });
      }
      if (String(url).includes('/contents/')) return new Response('Not Found', { status: 404 });
      return new Response(JSON.stringify({ private: false }), { status: 200 });
    },
  });
  const newFileResult = await newFilePublisher.publish(sealed, { repo: 'octocat/profile', branch: 'main', path: 'metrics.md' });
  assert.equal(newFileResult.status, 'published');
  assert.equal('sha' in newFileBody, false);

  // 4c. beforeUpload() returning false after confirmation rejects before GET /contents or PUT.
  let staleValid = true;
  let stalePutAttempted = false;
  const stalePublisher = new GitHubHeatmapPublisher({
    getSession: async () => ({ accessToken: 'ghp_test' }),
    confirm: async () => {
      staleValid = false; // revision bumped while modal was open!
      return true;
    },
    fetch: async (_url, init) => {
      if (init?.method === 'PUT') stalePutAttempted = true;
      return new Response(JSON.stringify({ private: false }), { status: 200 });
    },
  });
  const staleResult = await stalePublisher.publish(
    sealed,
    { repo: 'octocat/profile', branch: 'main', path: 'metrics.md' },
    { beforeUpload: () => staleValid },
  );
  assert.equal(staleResult.status, 'rejected');
  assert.equal(stalePutAttempted, false);
});

test('Wave 8 C9.3: persisted milestone earnedAt dates flow over RPC and render in MilestonesView', async t => {
  const dir = await tempDirectory(t, 'AgentDeck Wave8 C93 ');
  const fixedNow = Date.UTC(2026, 2, 20, 14, 0, 0);
  const milestones = new MilestoneEvaluator(dir, () => fixedNow);
  const snapshot = sampleSnapshot('codex', 12_000_000, [0, 1, 2, 3, 4, 5, 6]);
  const opened = panelFixture();
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 },
    window: { createWebviewPanel: () => opened.panel },
  });
  const prefs = { ...defaultAnalyticsPreferences(), timeZone: 'UTC', enableAchievements: true, autoRefreshExplorer: false };
  const analytics = new AnalyticsPanel('extension', () => true, {
    createReader: () => ({
      snapshot: p => (p === 'codex' ? snapshot : undefined),
      hydrate: async p => (p === 'codex' ? snapshot : undefined),
      refresh: async () => snapshot,
      invalidate() {},
      cancel() {},
      dispose() {},
    }),
    state: { preferences: async () => prefs, updatePreferences: async () => prefs },
    readAccounts: async () => [],
    evidence: { historyFor: async () => [], weeklyFor: async () => undefined },
    milestones,
  });
  t.after(() => analytics.dispose());

  analytics.open({ provider: 'codex', tab: 'milestones' });
  opened.receive({ type: 'analytics:ready' });
  await eventually(() => opened.posted.some(m => m.type === 'analytics:milestones'));

  const msMsg = opened.posted.findLast(m => m.type === 'analytics:milestones');
  assert.ok(msMsg);
  assert.equal(msMsg.earnedDates['codex:streak-7'], new Date(fixedNow).toISOString());
  assert.equal(msMsg.earnedDates['codex:volume-10m'], new Date(fixedNow).toISOString());

  // Render in bundled Explorer webview and verify earned date is displayed on earned badges.
  const { window } = new JSDOM(opened.panel.webview.html, { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => window.close());
  window.acquireVsCodeApi = () => ({ postMessage() {}, setState() {} });
  window.eval(readFileSync(join(__dirname, '../media/analytics/analytics.js'), 'utf8'));
  const send = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  send({
    type: 'analytics:init',
    activeProvider: 'codex',
    activeAccountId: 'all',
    activeTab: 'milestones',
    snapshots: { codex: snapshot },
    accountsByProvider: { codex: [], claude: [], antigravity: [] },
    preferences: prefs,
  });
  send(msMsg);

  const earnedCard = window.document.querySelector('[data-patch-key="milestone-codex:streak-7"]');
  assert.ok(earnedCard);
  const statusText = earnedCard.querySelector('.milestone-status')?.textContent ?? '';
  assert.match(statusText, /^Earned · /u);
  assert.match(statusText, /2026/u);

  // Hide and re-show the panel (retainContextWhenHidden: false recreates the webview and sends a fresh analytics:ready)
  // while preferences and snapshot data are unchanged -> analytics:milestones must still be re-emitted!
  opened.setVisible(false);
  const countBeforeReshow = opened.posted.length;
  opened.setVisible(true);
  opened.receive({ type: 'analytics:ready' });
  await eventually(() => opened.posted.slice(countBeforeReshow).some(m => m.type === 'analytics:milestones'));
  const reshowMessages = opened.posted.slice(countBeforeReshow);
  assert.equal(reshowMessages.filter(m => m.type === 'analytics:snapshot').length, 0, 'unchanged snapshot stays suppressed');
  assert.equal(reshowMessages.filter(m => m.type === 'analytics:preferences').length, 0, 'unchanged preferences stay suppressed');
  const reshowInit = reshowMessages.find(m => m.type === 'analytics:init');
  const reshowMs = reshowMessages.findLast(m => m.type === 'analytics:milestones');
  assert.ok(reshowInit);
  assert.ok(reshowMs);
  assert.equal(reshowMs.earnedDates['codex:streak-7'], new Date(fixedNow).toISOString());
  assert.equal(reshowMs.earnedDates['codex:volume-10m'], new Date(fixedNow).toISOString());

  // Mount a brand-new webview (fresh AnalyticsViewStore) and feed only the post-re-show messages
  const { window: window2 } = new JSDOM(opened.panel.webview.html, { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => window2.close());
  window2.acquireVsCodeApi = () => ({ postMessage() {}, setState() {} });
  window2.eval(readFileSync(join(__dirname, '../media/analytics/analytics.js'), 'utf8'));
  const send2 = data => window2.dispatchEvent(new window2.MessageEvent('message', { data }));
  send2(reshowInit);
  send2(reshowMs);
  const rehydratedCard = window2.document.querySelector('[data-patch-key="milestone-codex:streak-7"]');
  assert.ok(rehydratedCard);
  assert.match(rehydratedCard.querySelector('.milestone-status')?.textContent ?? '', /^Earned · .*2026/u);
});
