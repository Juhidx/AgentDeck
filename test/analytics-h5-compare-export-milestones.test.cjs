const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences.js');
const { evaluateMilestones, renderMilestoneBadgeSvg } = require('../dist/shared/analytics-milestones.js');
const { SvgArtifactExporter } = require('../dist/runtime/analytics/exporter.js');
const { MilestoneEvaluator } = require('../dist/runtime/analytics/milestones.js');
const { AnalyticsMaintenance } = require('../dist/runtime/analytics/maintenance.js');
const { EventEmitter, loadExtensionModule } = require('./helpers/vscode.cjs');

function makeBucket(overrides = {}) {
  return {
    turns: 4,
    totalTokens: 500_000,
    inputTokens: 200_000,
    outputTokens: 100_000,
    cacheReadTokens: 180_000,
    cacheWrite5mTokens: 20_000,
    cacheWrite1hTokens: 0,
    cacheWriteUnknownTokens: 0,
    reasoningTokens: 0,
    costUsd: 4.5,
    pricedTokens: 500_000,
    byModel: {
      'claude-sonnet-4-6': { tokens: 300_000, costUsd: 2.7, turns: 2 },
      'claude-opus-4-6': { tokens: 200_000, costUsd: 1.8, turns: 2 },
    },
    ...overrides,
  };
}

function makeSnapshot(provider, dayOffsets = [0, 1, 2, 3, 4, 5, 6]) {
  const buckets = {};
  const base = Date.UTC(2026, 2, 20, 12, 0, 0);
  for (const offset of dayOffsets) {
    const key = new Date(base - offset * 86_400_000).toISOString().slice(0, 13);
    buckets[key] = makeBucket({
      costUsd: provider === 'codex' ? 3.2 : 5.1,
      totalTokens: provider === 'codex' ? 1_800_000 : 2_000_000,
      pricedTokens: provider === 'codex' ? 1_800_000 : 2_000_000,
      cacheReadTokens: provider === 'codex' ? 1_550_000 : 1_750_000,
      byModel: provider === 'codex'
        ? { 'gpt-5.3-codex': { tokens: 1_000_000, costUsd: 2.0, turns: 2 }, 'o3-pro': { tokens: 500_000, costUsd: 0.8, turns: 1 }, 'gpt-5': { tokens: 300_000, costUsd: 0.4, turns: 1 } }
        : { 'claude-sonnet-4-6': { tokens: 1_200_000, costUsd: 3.1, turns: 2 }, 'claude-opus-4-6': { tokens: 800_000, costUsd: 2.0, turns: 2 } },
    });
  }
  return {
    provider,
    updatedAt: new Date(base).toISOString(),
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: provider === 'claude', branches: true, quotaHistory: true },
    buckets,
  };
}

test('SvgArtifactExporter seals previews with zero network calls, enforces revision checks, and verifies saved bytes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agentdeck-h5-export-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('Preview and local export must never make network calls');
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const exporter = new SvgArtifactExporter(() => Date.UTC(2026, 2, 20, 14, 0, 0));
  const preferences = defaultAnalyticsPreferences();
  const snapshots = [makeSnapshot('codex'), makeSnapshot('claude')];

  const activitySvg = exporter.preview({
    snapshots,
    options: { provider: 'compare', period: '30d', kind: 'activity-heatmap', format: 'svg', rangeDays: 90, scale: 'quantile', palette: 'ocean', theme: 'dark' },
    preferences,
    dataRevision: 10,
    pricingRevision: 2,
  });
  assert.equal(activitySvg.format, 'svg-heatmap');
  assert.match(activitySvg.content, /^<svg\b/u);
  assert.doesNotMatch(activitySvg.content, /<script/iu);

  const amountSvg = exporter.preview({
    snapshots,
    options: { provider: 'compare', period: '30d', kind: 'amount-heatmap', format: 'svg', rangeDays: 30, scale: 'log', palette: 'amber', theme: 'light' },
    preferences,
    dataRevision: 10,
    pricingRevision: 2,
  });
  assert.equal(amountSvg.format, 'svg-amount');
  assert.match(amountSvg.content, /Codex/u);
  assert.match(amountSvg.content, /Claude/u);

  const shareCard = exporter.preview({
    snapshots,
    options: { provider: 'claude', period: '30d', kind: 'share-card', format: 'svg', theme: 'dark' },
    preferences,
    dataRevision: 10,
    pricingRevision: 2,
  });
  assert.equal(shareCard.format, 'svg-card');
  assert.match(shareCard.content, /^<svg\b/u);

  for (const format of ['md', 'csv', 'json']) {
    const out = exporter.preview({
      snapshots,
      options: { provider: 'compare', period: '30d', kind: 'summary-table', format },
      preferences,
      dataRevision: 10,
      pricingRevision: 2,
    });
    assert.ok(out.bytes.byteLength > 0);
  }

  // Stale dataRevision or pricingRevision is refused.
  assert.equal(exporter.getSealed(activitySvg.previewId, 11, 2), undefined);
  assert.equal(exporter.getSealed(activitySvg.previewId, 10, 3), undefined);
  await assert.rejects(() => exporter.save(activitySvg.previewId, join(dir, 'stale.svg'), 11, 2), /stale/i);

  // Valid save writes exact sealed bytes and passes Buffer read-back verification.
  const dest = join(dir, 'activity.svg');
  const saved = await exporter.save(activitySvg.previewId, dest, 10, 2, { createOnly: true });
  assert.equal(saved.bytesWritten, activitySvg.bytes.byteLength);
  assert.equal(await readFile(dest, 'utf8'), activitySvg.content);
});

test('GitHubHeatmapPublisher enforces public_repo scope, refuses private repos, respects cancelled modal, and uploads exact bytes', async t => {
  const { GitHubHeatmapPublisher } = loadExtensionModule(t, 'github-publish', {});
  const exporter = new SvgArtifactExporter(() => Date.UTC(2026, 2, 20, 14, 0, 0));
  const sealed = exporter.preview({
    snapshots: [makeSnapshot('codex')],
    options: { provider: 'codex', period: '30d', kind: 'activity-heatmap', format: 'svg', rangeDays: 30 },
    preferences: defaultAnalyticsPreferences(),
    dataRevision: 1,
    pricingRevision: 1,
  });

  // 1. Private repository is refused before confirmation or PUT.
  let confirmCalled = false;
  let putCalled = false;
  const privatePublisher = new GitHubHeatmapPublisher({
    getSession: async () => ({ accessToken: 'ghp_test_token' }),
    confirm: async () => { confirmCalled = true; return true; },
    fetch: async (_url, init) => {
      if (init?.method === 'PUT') putCalled = true;
      return new Response(JSON.stringify({ private: true }), { status: 200 });
    },
  });
  const privateResult = await privatePublisher.publish(sealed, { repo: 'octocat/secret', branch: 'main', path: 'agentdeck/heatmap.svg' });
  assert.equal(privateResult.status, 'rejected');
  assert.equal(confirmCalled, false);
  assert.equal(putCalled, false);

  // 2. Cancelled confirmation stops before PUT.
  let cancelPutCalled = false;
  const cancelledPublisher = new GitHubHeatmapPublisher({
    getSession: async () => ({ accessToken: 'ghp_test_token' }),
    confirm: async message => {
      assert.match(message, /octocat\/profile/u);
      assert.match(message, /agentdeck\/heatmap\.svg/u);
      return false;
    },
    fetch: async (_url, init) => {
      if (init?.method === 'PUT') cancelPutCalled = true;
      return new Response(JSON.stringify({ private: false }), { status: 200 });
    },
  });
  const cancelResult = await cancelledPublisher.publish(sealed, { repo: 'octocat/profile', branch: 'main', path: 'agentdeck/heatmap.svg' });
  assert.equal(cancelResult.status, 'cancelled');
  assert.equal(cancelPutCalled, false);

  // 3. Confirmed public repository uploads exact base64 bytes and passes existing SHA.
  let uploadedBody;
  const okPublisher = new GitHubHeatmapPublisher({
    getSession: async () => ({ accessToken: 'ghp_test_token' }),
    confirm: async () => true,
    fetch: async (url, init) => {
      const target = String(url);
      if (init?.method === 'GET' && target.endsWith('/repos/octocat/profile')) {
        return new Response(JSON.stringify({ private: false }), { status: 200 });
      }
      if (init?.method === 'GET' && target.includes('/contents/')) {
        return new Response(JSON.stringify({ sha: 'abc123sha' }), { status: 200 });
      }
      if (init?.method === 'PUT') {
        uploadedBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ content: { html_url: 'https://github.com/octocat/profile/blob/main/agentdeck/heatmap.svg' } }), { status: 200 });
      }
      return new Response('', { status: 404 });
    },
  });
  const okResult = await okPublisher.publish(sealed, { repo: 'octocat/profile', branch: 'main', path: 'agentdeck/heatmap.svg' });
  assert.equal(okResult.status, 'published');
  assert.equal(uploadedBody.sha, 'abc123sha');
  assert.equal(uploadedBody.branch, 'main');
  assert.equal(uploadedBody.content, sealed.bytes.toString('base64'));
});

test('MilestoneEvaluator stays disabled by default, persists vector-only milestones when opted in, and integrates with AnalyticsMaintenance', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agentdeck-h5-milestones-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const evaluator = new MilestoneEvaluator(dir, () => Date.UTC(2026, 2, 20, 14, 0, 0));
  const snapshot = makeSnapshot('codex', [0, 1, 2, 3, 4, 5, 6]);

  // Disabled: zero badges, zero files written.
  assert.deepEqual(await evaluator.evaluate(snapshot, { enabled: false, timeZone: 'UTC' }), []);
  const maintenance = new AnalyticsMaintenance(dir);
  assert.deepEqual(await maintenance.inventory(), []);

  // Enabled: deterministic badges + vector SVG only + persisted milestones.json.
  const badges = await evaluator.evaluate(snapshot, { enabled: true, timeZone: 'UTC' });
  assert.ok(badges.length >= 5);
  assert.ok(badges.some(b => b.category === 'streak' && b.earned));
  assert.ok(badges.some(b => b.category === 'breadth' && b.earned));
  for (const badge of badges) {
    const svg = renderMilestoneBadgeSvg(badge);
    assert.match(svg, /^<svg\b/u);
    assert.doesNotMatch(svg, /data:image\/png|<image\b|<script\b/iu);
  }

  const inventory = await maintenance.inventory();
  assert.ok(inventory.some(entry => entry.category === 'milestones' && entry.count === 1));
  assert.equal(await maintenance.clear({ category: 'milestones' }), 1);
  assert.deepEqual(await maintenance.inventory(), []);

  // Corrupt milestones.json is quarantined cleanly.
  await writeFile(join(dir, 'milestones.json'), '{not-valid-json', 'utf8');
  assert.deepEqual(await evaluator.loadAwards(), []);
  const afterQuarantine = await maintenance.inventory();
  assert.ok(afterQuarantine.some(entry => entry.category === 'quarantine'));
});

test('CompareView, ExportView, and MilestonesView render cleanly in bundled Explorer JSDOM with non-summing honesty and preview-first gating', t => {
  const disposal = new EventEmitter();
  const messages = new EventEmitter();
  const viewState = new EventEmitter();
  const panel = {
    visible: true,
    viewColumn: -1,
    webview: {
      cspSource: 'https://fixture.invalid',
      options: {},
      html: '',
      asWebviewUri: uri => `https://fixture.invalid/${uri}`,
      onDidReceiveMessage: listener => messages.event(listener),
      postMessage: async () => true,
    },
    onDidDispose: listener => disposal.event(listener),
    onDidChangeViewState: listener => viewState.event(listener),
    reveal() {},
    dispose() { disposal.fire(); },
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
  const requests = [];
  window.acquireVsCodeApi = () => ({ postMessage: message => requests.push(structuredClone(message)), setState() {} });
  window.eval(readFileSync(join(__dirname, '../media/analytics/analytics.js'), 'utf8'));
  const send = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  const { document } = window;

  const prefs = { ...defaultAnalyticsPreferences(), timeZone: 'UTC' };
  const codex = makeSnapshot('codex');
  const claude = makeSnapshot('claude');
  const antigravity = makeSnapshot('antigravity');

  send({
    type: 'analytics:init',
    activeProvider: 'compare',
    activeAccountId: 'all',
    activeTab: 'today',
    snapshots: { codex, claude, antigravity },
    accountsByProvider: { codex: [], claude: [], antigravity: [] },
    preferences: prefs,
  });

  // CompareView renders separate provider cards + non-summing honesty banner.
  assert.match(document.getElementById('analytics-view').textContent, /never summed into a single USD or quota total/i);
  assert.equal(document.querySelectorAll('.compare-card').length, 3);
  assert.match(document.getElementById('analytics-view').textContent, /Antigravity tracks Gemini and Claude quota pools separately/i);

  // Navigate to Codex -> Export tab: Save & Publish disabled before preview, enabled after sealed preview.
  send({ type: 'analytics:navigate', provider: 'codex', tab: 'export' });
  assert.equal(document.querySelector('[data-focus-id="export-save"]').disabled, true);
  assert.equal(document.querySelector('[data-focus-id="export-github-publish"]').disabled, true);
  document.querySelector('[data-focus-id="export-generate"]').click();
  assert.equal(requests.at(-1).type, 'analytics:previewExport');

  send({
    type: 'analytics:exportPreview',
    previewId: 'a'.repeat(32),
    format: 'svg-heatmap',
    content: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"></svg>',
    dataRevision: 1,
    pricingRevision: 1,
  });
  assert.equal(document.querySelector('[data-focus-id="export-save"]').disabled, false);
  const previewImg = document.querySelector('img.export-svg-preview');
  assert.ok(previewImg);
  assert.match(previewImg.src, /^data:image\/svg\+xml;base64,/u);

  // Navigate to Milestones tab: renders vector SVG badges when enabled, and respects disable toggle.
  send({ type: 'analytics:navigate', tab: 'milestones' });
  const imgs = document.querySelectorAll('img.milestone-badge-svg');
  assert.ok(imgs.length >= 5);
  for (const img of imgs) assert.match(img.src, /^data:image\/svg\+xml;base64,/u);

  send({ type: 'analytics:preferences', preferences: { ...prefs, enableAchievements: false } });
  assert.match(document.getElementById('analytics-view').textContent, /turned off/i);
  document.querySelector('[data-focus-id="milestones-enable"]').click();
  assert.deepEqual(requests.at(-1), { type: 'analytics:patchPreferences', patch: { enableAchievements: true } });

  // Sanity check pure evaluateMilestones returns badges for activity-only providers too.
  const cursorBadges = evaluateMilestones({ provider: 'cursor', capabilities: { tokens: false, costs: false, sessions: false, projects: false, content: false, branches: false, quotaHistory: false }, activity: { sessions: 12 } });
  assert.equal(cursorBadges.length, 1);
  assert.equal(cursorBadges[0].earned, true);
});
