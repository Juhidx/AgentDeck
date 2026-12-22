const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');
const { parsePortableBundle } = require('../dist/shared/analytics-portable.js');
const { AccountOwnershipResolver, GitProjectResolver, parseOriginRemoteUrl } = require('../dist/runtime/analytics/project-identity.js');
const { PortableUsageExtractor } = require('../dist/runtime/analytics/portable-extractor.js');
const { AnalyticsReconciliationMatrix } = require('../dist/runtime/analytics/reconciliation-matrix.js');
const { AnalyticsArchiveStore } = require('../dist/runtime/analytics/portable-archive.js');
const { CrossProviderProjectAggregator } = require('../dist/runtime/analytics/project-aggregator.js');
const { AnalyticsIndexStore } = require('../dist/runtime/analytics/index-store.js');
const { AnalyticsStateStore } = require('../dist/runtime/analytics/state.js');
const { PricingCatalog } = require('../dist/runtime/analytics/pricing.js');
const { PricingOverrides } = require('../dist/runtime/analytics/pricing-rates.js');
const { tempDirectory } = require('./helpers/fixture.cjs');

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

  // Aggregate-only data has no owner evidence. Simulate an explicitly owned archive for reconciliation.
  assert.ok([...pc1Entries, ...pc2Entries].every(entry => entry.ownerAccountKey === 'unattributed'));
  for (const entry of [...pc1Entries, ...pc2Entries]) entry.ownerAccountKey = ownerKey;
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

  const root = await tempDirectory(t, 'agentdeck-wave1-git-');
  await mkdir(join(root, '.git'), { recursive: true });
  await writeFile(join(root, '.git', 'config'), cfg, 'utf8');
  const resolved = await new GitProjectResolver().resolve(root);
  assert.equal(resolved.projectKey, GitProjectResolver.projectKeyFromRemote('https://github.com/Juhidx/AgentDeck'));

  // Trailing comment on section header, case-insensitive section name, case-sensitive "origin", and quoted URLs.
  const quotedCfg = [
    '[remote "Origin"]',
    '\turl = https://github.com/wrong/case.git',
    '[REMOTE "origin"] # default remote',
    '\turl = "https://github.com/Juhidx/AgentDeck.git" ; inline comment',
  ].join('\n');
  assert.equal(parseOriginRemoteUrl(quotedCfg), 'https://github.com/Juhidx/AgentDeck.git');
});

test('AnalyticsIndexStore writes compact JSON and AnalyticsStateStore reads preferences lock-free with quarantine fallback', async t => {
  const root = await tempDirectory(t, 'agentdeck-wave1-store-');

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
  const esmDir = await tempDirectory(t, 'agentdeck-wave1-patch-');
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

test('archive import never persists untouched live entries and prevents double-counting across aggregation and export', async t => {
  const root = await tempDirectory(t, 'agentdeck-wave1-archive-');
  const archive = new AnalyticsArchiveStore(join(root, 'analytics'));
  const owner = AccountOwnershipResolver.ownerAccountKey('codex', 'dev-1');
  const myAccountKeys = new Set([owner]);

  const entry = (session, totalTokens, costUsd = 1) => ({
    entryDigest: AccountOwnershipResolver.entryDigest('codex', session),
    ownerAccountKey: owner,
    originId: '1111111111111111',
    provider: 'codex',
    utcBucket: '2026-04-01T10',
    model: 'gpt-5.3-codex',
    projectKey: 'folder:AgentDeck',
    projectLabel: 'AgentDeck',
    turns: 2,
    sessions: 1,
    inputTokens: totalTokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    pricedTokens: totalTokens,
    totalTokens,
    costUsd,
  });

  const liveOnly = entry('live-only-session', 5000, 2.0);
  const liveLower = entry('upgraded-session', 1000, 0.5);
  const archiveHigher = { ...liveLower, originId: '2222222222222222', totalTokens: 3000, inputTokens: 3000, pricedTokens: 3000, costUsd: 1.5 };
  const historical = { ...entry('historical-session', 2000, 0.8), originId: '2222222222222222' };

  const inBundle = {
    schemaVersion: 1,
    scope: 'overall',
    exportedAt: '2026-04-01T12:00:00.000Z',
    originId: '2222222222222222',
    entries: [historical, archiveHigher],
  };

  const preview = await archive.previewImport(inBundle, myAccountKeys, [liveOnly, liveLower]);
  assert.equal(preview.addedCells, 1);
  assert.equal(preview.updatedCells, 1);
  assert.equal(preview.skippedDuplicates, 0);

  await archive.commitImport(preview.importSealId, 'keep-higher');
  const imported = await archive.loadImported();
  assert.equal(imported.entries.some(e => e.entryDigest === liveOnly.entryDigest), false, 'Untouched live entry must not be persisted');
  assert.equal(imported.entries.length, 2, 'Only historical + upgraded archive entries should be persisted');

  // Aggregating live + imported must yield exact monotonic max (5000 + 3000 + 2000 = 10000), never 2x double-counted!
  const [project] = new CrossProviderProjectAggregator().aggregate({
    myEntries: [liveOnly, liveLower, ...imported.entries],
    myAccountKeys,
  });
  assert.equal(project.myUsage.combined.processedTokens, 10_000);
  assert.equal(project.myUsage.byProvider.codex.costUsd, 4.3);

  // Subsequent overall export must deduplicate overlapping live + imported entries as well.
  const outPath = join(root, 'reexport.json');
  const { bundle } = await archive.exportOverall([liveOnly, liveLower, ...imported.entries], outPath);
  assert.equal(bundle.entries.length, 3);
  assert.equal(bundle.entries.find(e => e.entryDigest === liveLower.entryDigest).totalTokens, 3000);
});

test('PortableUsageExtractor sanitizes unsafe labels, preserves zero-token turns, and keeps unattributed single-slice exact', () => {
  const extractor = new PortableUsageExtractor();
  const owner = AccountOwnershipResolver.ownerAccountKey('claude', 'u1');
  const myAccountKeys = new Set([owner]);

  const entries = extractor.extract([{
    provider: 'claude',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets: {
      '2026-04-01T10': {
        turns: 5,
        sessions: 1,
        inputTokens: 1000,
        outputTokens: 0,
        cacheReadTokens: 0,
        pricedTokens: 1000,
        totalTokens: 1000,
        costUsd: 0.5,
        byModel: {
          'claude-sonnet-4-6': { tokens: 1000, costUsd: 0.5, turns: 3 },
          'zero-token-model': { tokens: 0, costUsd: 0, turns: 2 },
        },
        byProjectHandle: {
          h1: { label: `org/sub\\${'x'.repeat(90)}`, tokens: 1000, pricedTokens: 1000, costUsd: 0.5, turns: 5 },
          h2: { label: '..', tokens: 0, pricedTokens: 0, costUsd: 0, turns: 1 },
        },
      },
      '2026-04-01T11': {
        turns: 3,
        sessions: 1,
        inputTokens: 777,
        outputTokens: 222,
        cacheReadTokens: 0,
        pricedTokens: 999,
        totalTokens: 999,
        costUsd: 0.1234567,
        byModel: { 'claude-sonnet-4-6': { tokens: 999, costUsd: 0.1234567, turns: 3 } },
        byProjectHandle: {},
      },
    },
  }], '1111111111111111', myAccountKeys);

  const bundle = {
    schemaVersion: 1,
    scope: 'overall',
    exportedAt: '2026-04-01T12:00:00.000Z',
    originId: '1111111111111111',
    entries,
  };
  assert.ok(parsePortableBundle(bundle), 'All extracted projectLabels must pass portable bundle validation');
  assert.ok(entries.some(e => e.model === 'zero-token-model' && e.turns > 0), 'Zero-token model with non-zero turns must be preserved');

  const unattributed = entries.find(e => e.utcBucket === '2026-04-01T11');
  assert.equal(unattributed.projectKey, 'unattributed');
  assert.equal(unattributed.totalTokens, 999);
  assert.equal(unattributed.turns, 3);
  assert.equal(unattributed.costUsd, 0.1234567);
});

test('AnalyticsReconciliationMatrix refreshes LRU order on duplicate seal ID and hashes all inputs', () => {
  let now = 1_000_000;
  const matrix = new AnalyticsReconciliationMatrix(() => now, 60_000);
  const owner = AccountOwnershipResolver.ownerAccountKey('codex', 'acct-1');
  const myAccountKeys = new Set([owner]);

  const makeEntry = (id, costUsd = 0.1) => ({
    entryDigest: AccountOwnershipResolver.entryDigest('codex', id),
    ownerAccountKey: owner,
    originId: 'aaaaaaaaaaaaaaaa',
    provider: 'codex',
    utcBucket: '2026-04-01T10',
    model: 'gpt-5.3-codex',
    projectKey: 'folder:AgentDeck',
    projectLabel: 'AgentDeck',
    turns: 1,
    sessions: 1,
    inputTokens: 100,
    outputTokens: 0,
    cacheReadTokens: 0,
    pricedTokens: 100,
    totalTokens: 100,
    costUsd,
  });
  const makeBundle = id => ({
    schemaVersion: 1,
    scope: 'overall',
    exportedAt: '2026-04-01T10:00:00.000Z',
    originId: 'aaaaaaaaaaaaaaaa',
    entries: [makeEntry(id)],
  });

  const pA = matrix.preview({ bundle: makeBundle('A'), existingEntries: [], myAccountKeys });
  const pB = matrix.preview({ bundle: makeBundle('B'), existingEntries: [], myAccountKeys });
  const pC = matrix.preview({ bundle: makeBundle('C'), existingEntries: [], myAccountKeys });
  // Re-previewing A at capacity (3) must NOT evict B and must promote A to most-recent.
  const pA2 = matrix.preview({ bundle: makeBundle('A'), existingEntries: [], myAccountKeys });
  assert.equal(pA2.importSealId, pA.importSealId);
  // Adding D now should evict B (oldest), keeping C, A, and D!
  matrix.preview({ bundle: makeBundle('D'), existingEntries: [], myAccountKeys });
  assert.throws(() => matrix.applySealed(pB.importSealId), /unknown or expired/i);
  assert.ok(matrix.applySealed(pA.importSealId));
  assert.ok(matrix.applySealed(pC.importSealId));

  // Changing existingEntries.costUsd or allowUnattributed must produce a distinct seal ID.
  const pCost1 = matrix.preview({ bundle: makeBundle('E'), existingEntries: [makeEntry('X', 0.1)], myAccountKeys });
  const pCost2 = matrix.preview({ bundle: makeBundle('E'), existingEntries: [makeEntry('X', 0.9)], myAccountKeys });
  assert.notEqual(pCost1.importSealId, pCost2.importSealId);
  const pAllow1 = matrix.preview({ bundle: makeBundle('E'), existingEntries: [], myAccountKeys, allowUnattributed: true });
  const pAllow2 = matrix.preview({ bundle: makeBundle('E'), existingEntries: [], myAccountKeys, allowUnattributed: false });
  assert.notEqual(pAllow1.importSealId, pAllow2.importSealId);
});
