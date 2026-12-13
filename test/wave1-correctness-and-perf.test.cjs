const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');
const { AccountOwnershipResolver, GitProjectResolver, parseOriginRemoteUrl } = require('../dist/runtime/analytics/project-identity.js');
const { PortableUsageExtractor } = require('../dist/runtime/analytics/portable-extractor.js');
const { AnalyticsReconciliationMatrix } = require('../dist/runtime/analytics/reconciliation-matrix.js');
const { AnalyticsIndexStore } = require('../dist/runtime/analytics/index-store.js');
const { AnalyticsStateStore } = require('../dist/runtime/analytics/state.js');
const { PricingCatalog } = require('../dist/runtime/analytics/pricing.js');
const { PricingOverrides } = require('../dist/runtime/analytics/pricing-rates.js');

test('PortableUsageExtractor emits salt-independent keys and preserves multi-model token splits', () => {
  const extractor = new PortableUsageExtractor();
  const ownerKey = AccountOwnershipResolver.ownerAccountKey('claude', 'user-123');
  const myAccountKeys = new Set([ownerKey]);

  const makeSnapshot = projectHandle => ({
    provider: 'claude',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets: {
      '2026-04-01T14': {
        turns: 10,
        sessions: 2,
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 4000,
        cacheWrite5mTokens: 500,
        pricedTokens: 6000,
        totalTokens: 6000,
        costUsd: 2.5,
        byModel: {
          'claude-sonnet-4-6': {
            tokens: 4000,
            costUsd: 1.5,
            turns: 6,
            pricingTokens: { freshInput: 600, cacheRead: 3000, output: 200, cacheWrite5m: 200 },
          },
          'claude-opus-4-6': {
            tokens: 2000,
            costUsd: 1.0,
            turns: 4,
            pricingTokens: { freshInput: 400, cacheRead: 1000, output: 300, cacheWrite5m: 300 },
          },
        },
        byProjectHandle: {
          [projectHandle]: { label: 'AgentDeck', tokens: 6000, pricedTokens: 6000, costUsd: 2.5, turns: 10 },
        },
      },
    },
  });

  // Two machines with completely different salt.key HMAC handles produce identical portable keys & digests.
  const pc1Entries = extractor.extract([makeSnapshot('a'.repeat(64))], '1111111111111111', myAccountKeys);
  const pc2Entries = extractor.extract([makeSnapshot('b'.repeat(64))], '2222222222222222', myAccountKeys);

  assert.equal(pc1Entries.length, 2, 'Both models must be preserved');
  assert.equal(pc2Entries.length, 2);
  assert.deepEqual(
    pc1Entries.map(e => ({ entryDigest: e.entryDigest, projectKey: e.projectKey, model: e.model })),
    pc2Entries.map(e => ({ entryDigest: e.entryDigest, projectKey: e.projectKey, model: e.model })),
  );

  for (const entry of pc1Entries) {
    assert.equal(entry.projectKey, 'folder:AgentDeck');
    assert.ok(!entry.projectKey.includes('aaaa'), 'Machine-local HMAC handle must not leak');
    assert.ok(entry.outputTokens > 0, 'outputTokens must be preserved');
    assert.ok(entry.cacheReadTokens > 0, 'cacheReadTokens must be preserved');
  }

  // Reconciling PC1 backup against PC2 live entries deduplicates 100% cleanly.
  const matrix = new AnalyticsReconciliationMatrix();
  const preview = matrix.preview({
    bundle: { schemaVersion: 1, scope: 'overall', exportedAt: '2026-04-01T15:00:00.000Z', originId: '1111111111111111', entries: pc1Entries },
    existingEntries: pc2Entries,
    myAccountKeys,
  });
  assert.equal(preview.addedCells, 0);
  assert.equal(preview.updatedCells, 0);
  assert.equal(preview.skippedDuplicates, 2);
});

test('AnalyticsReconciliationMatrix seals hash content, expire by TTL, and clear on demand', () => {
  let now = 1_000_000;
  const matrix = new AnalyticsReconciliationMatrix(() => now, 60_000);
  const owner = AccountOwnershipResolver.ownerAccountKey('codex', 'acct-1');
  const myAccountKeys = new Set([owner]);

  const makeBundle = (sessionId, tokens) => ({
    schemaVersion: 1,
    scope: 'overall',
    exportedAt: '2026-04-01T10:00:00.000Z',
    originId: 'aaaaaaaaaaaaaaaa',
    entries: [{
      entryDigest: AccountOwnershipResolver.entryDigest('codex', sessionId),
      ownerAccountKey: owner,
      originId: 'aaaaaaaaaaaaaaaa',
      provider: 'codex',
      utcBucket: '2026-04-01T10',
      model: 'gpt-5.3-codex',
      projectKey: 'folder:AgentDeck',
      projectLabel: 'AgentDeck',
      turns: 1,
      sessions: 1,
      inputTokens: tokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      pricedTokens: tokens,
      totalTokens: tokens,
      costUsd: 0.1,
    }],
  });

  const p1 = matrix.preview({ bundle: makeBundle('sess-A', 100), existingEntries: [], myAccountKeys });
  const p2 = matrix.preview({ bundle: makeBundle('sess-B', 100), existingEntries: [], myAccountKeys });
  assert.notEqual(p1.importSealId, p2.importSealId, 'Distinct bundles with equal counts must produce distinct seal IDs');

  // TTL eviction
  now += 61_000;
  assert.throws(() => matrix.applySealed(p1.importSealId), /expired|unknown/i);

  // Explicit clearSeals
  const p3 = matrix.preview({ bundle: makeBundle('sess-C', 200), existingEntries: [], myAccountKeys });
  matrix.clearSeals();
  assert.throws(() => matrix.applySealed(p3.importSealId), /expired|unknown/i);
});

test('parseOriginRemoteUrl handles CRLF, comments, and ignores unrelated remotes', async t => {
  const cfg = [
    '# Top comment',
    '[core]',
    '\trepositoryformatversion = 0',
    '[remote "upstream"]',
    '\turl = https://github.com/other/repo.git',
    '[remote "origin"]',
    '\t; comment inside origin',
    '\turl = git@github.com:Juhidx/AgentDeck.git # trailing comment',
    '\tfetch = +refs/heads/*:refs/remotes/origin/*',
  ].join('\r\n');
  assert.equal(parseOriginRemoteUrl(cfg), 'git@github.com:Juhidx/AgentDeck.git');

  const root = await mkdtemp(join(tmpdir(), 'agentdeck-wave1-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.git'), { recursive: true });
  await writeFile(join(root, '.git', 'config'), cfg, 'utf8');
  const resolved = await new GitProjectResolver().resolve(root);
  assert.equal(resolved.projectKey, GitProjectResolver.projectKeyFromRemote('https://github.com/Juhidx/AgentDeck'));
});

test('AnalyticsIndexStore writes compact JSON and AnalyticsStateStore reads preferences lock-free with quarantine fallback', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agentdeck-wave1-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const indexStore = new AnalyticsIndexStore(root);
  const homeHash = 'c'.repeat(64);
  const target = { provider: 'codex', homeHash };
  const checkpoint = {
    schemaVersion: 1,
    provider: 'codex',
    homeHash,
    updatedAt: '2026-04-01T12:00:00.000Z',
    files: {},
  };
  await indexStore.update(target, async () => checkpoint);
  const raw = await readFile(join(root, `codex-${homeHash}.index.json`), 'utf8');
  assert.equal(raw.trim().includes('\n'), false, 'Machine-only checkpoint JSON should be compact single-line');
  const loaded = await indexStore.read(target);
  assert.deepEqual(loaded, checkpoint);

  const stateStore = new AnalyticsStateStore(root);
  await stateStore.updatePreferences({ displayCurrency: 'EUR' });
  const prefs = await stateStore.preferences();
  assert.equal(prefs.displayCurrency, 'EUR');

  // Corrupt preferences should still trigger quarantine safely via fallback lock path.
  await writeFile(join(root, 'preferences.json'), '{not-valid-json', 'utf8');
  const recovered = await stateStore.preferences();
  assert.equal(recovered.displayCurrency, 'USD');
});

test('PricingCatalog memoizes resolutions and invalidates cache on updateOverrides', () => {
  const catalog = new PricingCatalog(new PricingOverrides(''));
  const policy = { mode: 'strict' };
  const first = catalog.resolve('custom-test-model', policy);
  assert.equal(first.source, 'unpriced');
  assert.equal(catalog.resolve('custom-test-model', policy), first, 'Repeated resolution should return memoized entry');

  catalog.updateOverrides(JSON.stringify({ 'custom-test-model': { input: 5, output: 15 } }));
  const updated = catalog.resolve('custom-test-model', policy);
  assert.equal(updated.source, 'override');
  assert.equal(updated.price.input, 5);
});

test('patch.ts reconciles large unkeyed sibling lists in order while reusing existing DOM nodes', async t => {
  const esmDir = await mkdtemp(join(tmpdir(), 'agentdeck-wave1-patch-'));
  t.after(() => rm(esmDir, { recursive: true, force: true }));
  await writeFile(join(esmDir, 'package.json'), '{"type":"module"}', 'utf8');
  const patchSrc = await readFile(join(__dirname, '..', 'media', 'modules', 'webview', 'patch.js'), 'utf8');
  await writeFile(join(esmDir, 'patch.js'), patchSrc, 'utf8');
  const { patch } = await import(pathToFileURL(join(esmDir, 'patch.js')).href);
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
  const origDocument = globalThis.document;
  const origHTMLElement = globalThis.HTMLElement;
  const origElement = globalThis.Element;
  const origText = globalThis.Text;
  const origHTMLDetails = globalThis.HTMLDetailsElement;
  const origHTMLInput = globalThis.HTMLInputElement;
  const origHTMLSelect = globalThis.HTMLSelectElement;
  try {
    globalThis.document = dom.window.document;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.Element = dom.window.Element;
    globalThis.Text = dom.window.Text;
    globalThis.HTMLDetailsElement = dom.window.HTMLDetailsElement;
    globalThis.HTMLInputElement = dom.window.HTMLInputElement;
    globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;

    const host = dom.window.document.getElementById('host');
    const makeItems = (n, prefix) => Array.from({ length: n }, (_, i) => {
      const span = dom.window.document.createElement('span');
      span.className = 'cell';
      span.textContent = `${prefix}-${i}`;
      return span;
    });
    patch(host, makeItems(200, 'a'));
    const firstRefs = [...host.children];
    assert.equal(firstRefs.length, 200);
    assert.equal(firstRefs[0].textContent, 'a-0');
    assert.equal(firstRefs[199].textContent, 'a-199');

    // Update to 150 items: first 150 nodes must be reused in place and trailing 50 removed.
    patch(host, makeItems(150, 'b'));
    assert.equal(host.children.length, 150);
    assert.equal(host.children[0], firstRefs[0]);
    assert.equal(host.children[149], firstRefs[149]);
    assert.equal(host.children[0].textContent, 'b-0');
    assert.equal(host.children[149].textContent, 'b-149');
  } finally {
    globalThis.document = origDocument;
    globalThis.HTMLElement = origHTMLElement;
    globalThis.Element = origElement;
    globalThis.Text = origText;
    globalThis.HTMLDetailsElement = origHTMLDetails;
    globalThis.HTMLInputElement = origHTMLInput;
    globalThis.HTMLSelectElement = origHTMLSelect;
    dom.window.close();
  }
});
