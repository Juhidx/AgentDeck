const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { mkdir, readdir, readFile, stat, symlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { setImmediate } = require('node:timers/promises');
const zlib = require('node:zlib');
const { JSDOM } = require('jsdom');
const { emptyUsageBucket } = require('../dist/shared/analytics-buckets');
const { buildProviderInsights } = require('../dist/shared/analytics-insights');
const { defaultAnalyticsPreferences, parseAnalyticsPreferencesPatch } = require('../dist/shared/analytics-preferences');
const { AdviceFeedbackStore, AdviceOrchestrator } = require('../dist/runtime/analytics/advice');
const { SvgArtifactExporter } = require('../dist/runtime/analytics/exporter');
const { scanAnalyticsLogs } = require('../dist/runtime/analytics/log-scan');
const { AnalyticsArchiveStore } = require('../dist/runtime/analytics/portable-archive');
const { AnalyticsStateStore } = require('../dist/runtime/analytics/state');
const { hasNativeZstd, streamZstdLines } = require('../dist/runtime/analytics/zstd');
const { SessionEventFallback } = require('../dist/runtime/event-store');
const { FileReplacedError, readSnapshot, writeAtomically } = require('../dist/runtime/files');
const { eventually, tempDirectory } = require('./helpers/fixture.cjs');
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

function mountAnalyticsDom(t) {
  const html = `<!doctype html><html><body>
    <p id="status"></p><button id="refresh"></button><button id="cancel"></button>
    <div id="providers"></div><div id="accounts"></div><p id="account-scope"></p>
    <section id="provider-panel"><div id="view-tabs"></div><section id="analytics-view"></section></section>
  </body></html>`;
  const { window } = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => window.close());
  const posted = [];
  window.acquireVsCodeApi = () => ({
    postMessage: message => posted.push(structuredClone(message)),
    setState() {},
  });
  window.eval(readFileSync(join(__dirname, '../media/analytics/analytics.js'), 'utf8'));
  const send = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  return { window, document: window.document, posted, send };
}

function sampleSnapshot(provider = 'claude', overrides = {}) {
  const day = new Date().toISOString().slice(0, 10);
  return {
    provider,
    capabilities: {
      tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false,
    },
    buckets: {
      [`${day}T12`]: {
        ...emptyUsageBucket(),
        turns: 4,
        sessions: 1,
        inputTokens: 100_000,
        outputTokens: 50_000,
        cacheReadTokens: 1_000_000,
        cacheWrite5mTokens: 200_000,
        totalTokens: 1_350_000,
        pricedTokens: 1_350_000,
        costUsd: 2.10,
        byModel: {
          'claude-sonnet-4': {
            tokens: 1_350_000,
            costUsd: 2.10,
            turns: 4,
            pricingTokens: {
              freshInput: 100_000,
              cacheRead: 1_000_000,
              cacheWrite5m: 200_000,
              output: 50_000,
            },
          },
        },
        byProjectHandle: {
          proj1: { label: 'agentdeck', tokens: 1_350_000, costUsd: 2.10, turns: 4 },
        },
      },
    },
    ...overrides,
  };
}

test('Wave 4 B1: SettingsView controls keep working and sync live DOM values across async patch() re-renders', async t => {
  const { window, document, posted, send } = mountAnalyticsDom(t);
  const prefs = {
    ...defaultAnalyticsPreferences(),
    compactNumbers: false,
    customModelPricingJson: '{"m":{"input":1,"output":2}}',
  };
  send({
    type: 'analytics:init',
    activeProvider: 'codex',
    activeAccountId: 'all',
    activeTab: 'settings',
    snapshots: { codex: sampleSnapshot('codex') },
    accountsByProvider: { codex: [], claude: [], antigravity: [] },
    preferences: prefs,
  });

  // Trigger an async inventory re-render (calls patch() in place, retaining DOM inputs).
  send({ type: 'analytics:inventory', entries: [] });
  await setImmediate();

  // Toggle compactNumbers checkbox AFTER patch(): must emit true, not stale template false.
  const compact = document.querySelector('input[data-focus-id="settings-compact"]');
  assert.ok(compact);
  assert.equal(compact.checked, false);
  compact.checked = true;
  compact.dispatchEvent(new window.Event('change', { bubbles: true }));
  const toggleMsg = posted.findLast(m => m.type === 'analytics:patchPreferences' && 'compactNumbers' in m.patch);
  assert.equal(toggleMsg?.patch.compactNumbers, true);

  // Edit custom timezone AFTER patch() and apply.
  const tzInput = document.querySelector('input[data-focus-id="settings-timezone-custom"]');
  const tzApply = document.querySelector('button[data-focus-id="settings-timezone-apply"]');
  assert.ok(tzInput && tzApply);
  tzInput.value = 'Europe/Helsinki';
  tzInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  tzApply.click();
  const tzMsg = posted.findLast(m => m.type === 'analytics:patchPreferences' && 'timeZone' in m.patch);
  assert.equal(tzMsg?.patch.timeZone, 'Europe/Helsinki');

  // Edit pricing <textarea> AFTER patch() (verifies HTMLTextAreaElement.oninput patching) and save.
  const textarea = document.querySelector('textarea[data-focus-id="settings-custom-pricing"]');
  const savePricing = document.querySelector('button[data-focus-id="settings-save-pricing"]');
  const clearPricing = document.querySelector('button[data-focus-id="settings-clear-pricing"]');
  assert.ok(textarea && savePricing && clearPricing);
  const updatedJson = '{"custom-x":{"input":5,"output":10}}';
  textarea.value = updatedJson;
  textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
  savePricing.click();
  const pricingMsg = posted.findLast(m => m.type === 'analytics:patchPreferences' && 'customModelPricingJson' in m.patch);
  assert.equal(pricingMsg?.patch.customModelPricingJson, updatedJson);

  // Click Clear overrides: live textarea.value must visually sync to '' when unfocused.
  clearPricing.focus();
  clearPricing.click();
  assert.equal(textarea.value, '');

  // External preferences reset must also visually sync checkbox .checked property.
  send({ type: 'analytics:preferences', preferences: { ...prefs, compactNumbers: false } });
  await setImmediate();
  assert.equal(compact.checked, false);
});

test('Wave 4 B1: ByokAdvicePanel and ExportView inputs survive async patch() and allow clearing baseUrl', async t => {
  const { window, document, posted, send } = mountAnalyticsDom(t);
  const prefs = {
    ...defaultAnalyticsPreferences(),
    advice: {
      enabled: false,
      provider: 'openai-compatible',
      model: 'gpt-4.1-mini',
      baseUrl: 'https://custom.example.test/v1/chat/completions',
      maxTokens: 1024,
    },
  };
  send({
    type: 'analytics:init',
    activeProvider: 'codex',
    activeAccountId: 'all',
    activeTab: 'insights',
    snapshots: { codex: sampleSnapshot('codex') },
    accountsByProvider: { codex: [], claude: [], antigravity: [] },
    preferences: prefs,
  });

  // Trigger async adviceState re-render via patch().
  send({
    type: 'analytics:adviceState',
    hasApiKey: true,
    feedback: { entries: [], appliedCount: 0, helpfulCount: 0, snoozedIds: [] },
  });
  await setImmediate();

  // Enable BYOK checkbox after patch().
  const enabledBox = document.querySelector('input[data-focus-id="advice-enabled"]');
  assert.ok(enabledBox);
  enabledBox.checked = true;
  enabledBox.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(posted.findLast(m => m.type === 'analytics:patchPreferences')?.patch.advice?.enabled, true);

  // Edit model input after patch().
  const modelInput = document.querySelector('input[data-focus-id="advice-model"]');
  const saveModel = document.querySelector('button[data-focus-id="advice-save-model"]');
  modelInput.value = 'gpt-5-mini';
  modelInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  saveModel.click();
  assert.equal(posted.findLast(m => m.type === 'analytics:patchPreferences')?.patch.advice?.model, 'gpt-5-mini');

  // Clear previously saved baseUrl after patch().
  const urlInput = document.querySelector('input[data-focus-id="advice-baseurl"]');
  const saveUrl = document.querySelector('button[data-focus-id="advice-save-baseurl"]');
  urlInput.value = '';
  urlInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  saveUrl.click();
  assert.deepEqual(posted.findLast(m => m.type === 'analytics:patchPreferences')?.patch, { advice: { baseUrl: '' } });

  // Verify preferences parser & AnalyticsStateStore clear baseUrl cleanly on disk.
  const dir = await tempDirectory(t, 'AgentDeck Wave4 BaseUrl ');
  const store = new AnalyticsStateStore(dir);
  await store.updatePreferences({ advice: { baseUrl: 'https://custom.example.test/v1' } });
  const parsedClear = parseAnalyticsPreferencesPatch({ advice: { baseUrl: '' } });
  assert.deepEqual(parsedClear, { advice: { baseUrl: '' } });
  const cleared = await store.updatePreferences(parsedClear);
  assert.equal('baseUrl' in cleared.advice, false);
  const reloaded = await store.preferences();
  assert.equal('baseUrl' in reloaded.advice, false);

  // ExportView GitHub form inputs survive async exportPreview patch() and reject extra repo slashes.
  send({ type: 'analytics:navigate', tab: 'export' });
  send({
    type: 'analytics:exportPreview',
    previewId: 'preview-12345678',
    format: 'markdown',
    content: '# summary',
    dataRevision: 1,
    pricingRevision: 1,
  });
  await setImmediate();

  const repoInput = document.querySelector('input[data-focus-id="export-gh-repo"]');
  const branchInput = document.querySelector('input[data-focus-id="export-gh-branch"]');
  const pathInput = document.querySelector('input[data-focus-id="export-gh-path"]');
  const publishBtn = document.querySelector('button[data-focus-id="export-github-publish"]');
  assert.ok(repoInput && branchInput && pathInput && publishBtn);

  repoInput.value = 'octocat/profile/extra';
  repoInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  publishBtn.click();
  assert.equal(posted.some(m => m.type === 'analytics:publishGitHub'), false);

  repoInput.value = 'octocat/profile';
  repoInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  branchInput.value = 'docs';
  branchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  pathInput.value = 'metrics/usage.md';
  pathInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  publishBtn.click();
  const publishMsg = posted.findLast(m => m.type === 'analytics:publishGitHub');
  assert.deepEqual(publishMsg, {
    type: 'analytics:publishGitHub',
    previewId: 'preview-12345678',
    owner: 'octocat',
    repo: 'profile',
    branch: 'docs',
    path: 'metrics/usage.md',
  });
});

test('Wave 4 B2: Zstd pass budget clamps cleanly without RangeError and streams via verified FD', async t => {
  if (!hasNativeZstd() || typeof zlib.zstdCompressSync !== 'function') {
    t.skip('Native Zstd compression not available on this Node runtime');
    return;
  }
  const dir = await tempDirectory(t, 'AgentDeck Wave4 Zstd ');
  const line = JSON.stringify({
    timestamp: '2026-03-20T12:00:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0, total_tokens: 150 },
        last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0, total_tokens: 150 },
      },
    },
  }) + '\n';
  const zstPayload = zlib.zstdCompressSync(Buffer.from(line.repeat(20), 'utf8'));
  const zstPath = join(dir, 'first.jsonl.zst');
  const jsonlPath = join(dir, 'second.jsonl');
  await writeFile(zstPath, zstPayload);
  await writeFile(jsonlPath, line);

  const handle1 = '1'.repeat(64);
  const handle2 = '2'.repeat(64);
  const smallBudget = Math.max(10, Math.floor(zstPayload.byteLength / 2));

  // Pass 1: zst archive exceeds smallBudget as first file -> completes forward progress, sets budgetExhausted,
  // and does NOT crash with RangeError on the trailing second.jsonl!
  const pass1 = await scanAnalyticsLogs({
    root: dir,
    files: [
      { relativePath: 'first.jsonl.zst', handle: handle1 },
      { relativePath: 'second.jsonl', handle: handle2 },
    ],
    previous: {},
    maxBytes: smallBudget,
    codex: { previous: {} },
  }, new AbortController().signal, () => undefined);
  assert.equal(pass1.budgetExhausted, true);
  assert.ok(pass1.files[handle1]);
  assert.equal(pass1.files[handle2], undefined);

  // Pass 2: with pass1 cursor saved, trailing second.jsonl scans cleanly.
  const pass2 = await scanAnalyticsLogs({
    root: dir,
    files: [
      { relativePath: 'first.jsonl.zst', handle: handle1 },
      { relativePath: 'second.jsonl', handle: handle2 },
    ],
    previous: { [handle1]: pass1.files[handle1].cursor },
    maxBytes: 1024 * 1024,
    codex: { previous: {} },
  }, new AbortController().signal, () => undefined);
  assert.equal(pass2.budgetExhausted, false);
  assert.ok(pass2.files[handle2]);

  // FD verification rejects changed file info via FileReplacedError.
  const info = await stat(zstPath);
  const staleInfo = { ...info, size: info.size + 1 };
  await assert.rejects(
    streamZstdLines(zstPath, info.size, new AbortController().signal, () => undefined, () => undefined, { expectedInfo: staleInfo }),
    FileReplacedError,
  );
});

test('Wave 4 B4: locked archive/advice stores preserve concurrent imports and quarantine only genuine corruption', async t => {
  const dir = await tempDirectory(t, 'AgentDeck Wave4 ArchiveLock ');
  const store = new AnalyticsArchiveStore(dir, () => Date.UTC(2026, 3, 1, 12, 0, 0));
  const myAccountKey = `codex:${'1'.repeat(24)}`;
  const myAccounts = new Set([myAccountKey]);

  const makeBundle = (digest, tokens) => ({
    schemaVersion: 1,
    scope: 'overall',
    exportedAt: '2026-04-01T10:00:00.000Z',
    originId: 'aaaaaaaaaaaaaaaa',
    entries: [{
      ownerAccountKey: myAccountKey,
      originId: 'aaaaaaaaaaaaaaaa',
      provider: 'codex',
      utcBucket: '2026-04-01T10',
      model: 'gpt-5',
      projectKey: 'folder:repo',
      projectLabel: 'repo',
      entryDigest: digest,
      turns: 1,
      sessions: 1,
      inputTokens: tokens,
      outputTokens: 100,
      cacheReadTokens: 0,
      pricedTokens: tokens + 100,
      totalTokens: tokens + 100,
      costUsd: 0.5,
    }],
  });

  // Preview two bundles against the same initial empty state, then commit both sequentially:
  // commitImport() re-reads under .state.lock so B must NOT clobber A!
  const previewA = await store.previewImport(makeBundle('a'.repeat(24), 1000), myAccounts);
  const previewB = await store.previewImport(makeBundle('b'.repeat(24), 2000), myAccounts);
  await store.commitImport(previewA.importSealId);
  await store.commitImport(previewB.importSealId);

  const loaded = await store.loadImported();
  assert.equal(loaded.entries.length, 2);
  assert.deepEqual(loaded.entries.map(e => e.entryDigest).sort(), ['a'.repeat(24), 'b'.repeat(24)]);

  // Genuine JSON corruption is quarantined cleanly via shared quarantineCorruptFile().
  await writeFile(join(dir, 'imported', 'imported-bundles.json'), '{not-valid-json');
  const recovered = await store.loadImported();
  assert.deepEqual(recovered.entries, []);
  const importedFiles = await readdir(join(dir, 'imported'));
  assert.ok(importedFiles.some(name => name.startsWith('imported-bundles.json.corrupt-')));

  // AdviceFeedbackStore also quarantines corrupt JSON via shared quarantineCorruptFile().
  const adviceStore = new AdviceFeedbackStore(dir, () => Date.UTC(2026, 3, 1, 12, 0, 0));
  await writeFile(join(dir, 'advice-feedback.json'), '{corrupt');
  assert.deepEqual(await adviceStore.load(), []);
  const dirFiles = await readdir(dir);
  assert.ok(dirFiles.some(name => name.startsWith('advice-feedback.json.corrupt-')));
});

test('Wave 4 B5: AdviceOrchestrator bounds streaming reads, rejects credential URLs, parses prose with braces; GitHub & event store harden boundaries', async t => {
  const dir = await tempDirectory(t, 'AgentDeck Wave4 Security ');
  const snapshot = sampleSnapshot('claude');
  const report = buildProviderInsights(snapshot, { period: '30d', timeZone: 'UTC' });
  const basePrefs = {
    ...defaultAnalyticsPreferences(),
    advice: { enabled: true, provider: 'openai-compatible', model: 'gpt-4.1-mini', maxTokens: 512 },
  };

  // Credentialed baseUrl rejected in resolveAdviceEndpoint.
  const credOrch = new AdviceOrchestrator({ get: async () => 'sk-test', set: async () => undefined, delete: async () => undefined });
  assert.throws(() => credOrch.prepare({
    provider: 'claude', mode: 'advice', includePromptSamples: false, report, sourceRevision: 1,
    preferences: { ...basePrefs, advice: { ...basePrefs.advice, baseUrl: 'https://user:pass@api.example.test/v1' } },
  }), /HTTPS without credentials/);

  // Oversized streaming response (>256 KiB) rejected cleanly without buffering everything.
  const hugeOrch = new AdviceOrchestrator(
    { get: async () => 'sk-test', set: async () => undefined, delete: async () => undefined },
    async () => new Response('x'.repeat(300 * 1024), { status: 200 }),
  );
  const hugeSeal = hugeOrch.prepare({
    provider: 'claude', mode: 'advice', includePromptSamples: false, report, preferences: basePrefs, sourceRevision: 1,
  });
  const hugeRes = await hugeOrch.send(hugeSeal.sealId, basePrefs, 1);
  assert.equal(hugeRes.status, 'error');
  assert.match(hugeRes.error ?? '', /maximum size/i);

  // LLM prose containing {placeholder} braces before valid JSON object parses cleanly.
  const proseOrch = new AdviceOrchestrator(
    { get: async () => 'sk-test', set: async () => undefined, delete: async () => undefined },
    async () => new Response(JSON.stringify({
      choices: [{
        message: {
          content: 'Avoid {temp} bloat before calling tools. Here is the JSON: {"recommendations":[{"id":"r1","title":"Reuse cache","category":"cache","summary":"Keep prompts stable"}]} Thanks!',
        },
      }],
    }), { status: 200 }),
  );
  const proseSeal = proseOrch.prepare({
    provider: 'claude', mode: 'advice', includePromptSamples: false, report, preferences: basePrefs, sourceRevision: 1,
  });
  const proseRes = await proseOrch.send(proseSeal.sealId, basePrefs, 1);
  assert.equal(proseRes.status, 'ok');
  assert.equal(proseRes.recommendations?.length, 1);
  assert.equal(proseRes.recommendations?.[0]?.id, 'r1');

  // GitHubHeatmapPublisher rejects extra repo segments, backslashes, '.' segments, and passes redirect: 'error'.
  const { GitHubHeatmapPublisher } = loadExtensionModule(t, 'github-publish', {});
  const exporter = new SvgArtifactExporter(() => Date.UTC(2026, 2, 20, 14, 0, 0));
  const sealed = exporter.preview({
    snapshots: [sampleSnapshot('codex')],
    options: { provider: 'codex', period: '30d', kind: 'summary-table', format: 'md' },
    preferences: defaultAnalyticsPreferences(),
    dataRevision: 1,
    pricingRevision: 1,
  });
  let seenRedirect;
  const publisher = new GitHubHeatmapPublisher({
    getSession: async () => ({ accessToken: 'ghp_test' }),
    confirm: async () => false,
    fetch: async (_url, init) => {
      seenRedirect = init?.redirect;
      return new Response(JSON.stringify({ private: false }), { status: 200 });
    },
  });
  for (const bad of [
    { repo: 'a/b/c', branch: 'main', path: 'ok.md' },
    { repo: 'octocat/profile', branch: 'main', path: 'a\\b.md' },
    { repo: 'octocat/profile', branch: 'main', path: './ok.md' },
  ]) {
    const res = await publisher.publish(sealed, bad);
    assert.equal(res.status, 'rejected');
  }
  await publisher.publish(sealed, { repo: 'octocat/profile', branch: 'main', path: 'docs/ok.md' });
  assert.equal(seenRedirect, 'error');

  // Event store ignores >64 KiB event files safely via readBoundedFile.
  const eventsDir = join(dir, 'events');
  await mkdir(eventsDir, { recursive: true });
  await writeFile(join(eventsDir, 'oversized.json'), 'a'.repeat(70 * 1024));
  const fallback = new SessionEventFallback(dir);
  assert.deepEqual(await fallback.read(new Set()), []);

  // readSnapshot retries transient FileReplacedError when an atomic rename races lstat/open.
  const atomicPath = join(dir, 'atomic-state.json');
  await writeAtomically(atomicPath, '{"step":0}');
  const reads = Promise.all(Array.from({ length: 12 }, async () => {
    const snap = await readSnapshot(atomicPath);
    assert.ok(snap.content);
    JSON.parse(snap.content.toString('utf8'));
  }));
  const writes = (async () => {
    for (let step = 1; step <= 12; step++) {
      await writeAtomically(atomicPath, JSON.stringify({ step }), { sync: false });
    }
  })();
  await Promise.all([reads, writes]);

  // readSnapshot rejects directory/non-regular file cleanly with expected error message.
  await assert.rejects(readSnapshot(eventsDir), /Expected a regular file/);
  // Best-effort symlink rejection check where OS permits creating symlinks without elevation.
  const targetFile = join(dir, 'real.txt');
  const linkFile = join(dir, 'link.txt');
  await writeFile(targetFile, 'hello');
  try {
    await symlink(targetFile, linkFile);
    await assert.rejects(readSnapshot(linkFile));
  } catch (error) {
    if (error && error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
  }
});

test('Wave 4 B6: AnalyticsPanel hydrates Compare, scans on enableContentAnalysis ON, hydrates closed backups, and focuses Export tab', async t => {
  const dir = await tempDirectory(t, 'AgentDeck Wave4 Panel ');
  const opened = panelFixture();
  const outPath = join(dir, 'backup.json');
  const importPath = join(dir, 'incoming.json');
  await writeFile(importPath, JSON.stringify({
    schemaVersion: 1,
    scope: 'overall',
    exportedAt: '2026-04-01T10:00:00.000Z',
    originId: 'bbbbbbbbbbbbbbbb',
    entries: [],
  }));

  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 },
    Uri: { file: p => ({ fsPath: p }), joinPath: (...parts) => parts.join('/') },
    window: {
      createWebviewPanel: () => opened.panel,
      showSaveDialog: async () => ({ fsPath: outPath }),
      showOpenDialog: async () => [{ fsPath: importPath }],
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
    },
  });

  const codexSnap = sampleSnapshot('codex');
  const claudeSnap = sampleSnapshot('claude');
  let claudeScans = 0;
  let hydratedProviders = [];
  const createReader = () => {
    const cache = new Map();
    return {
      snapshot: provider => cache.get(provider),
      hydrate: async provider => {
        hydratedProviders.push(provider);
        const snap = provider === 'codex' ? codexSnap : provider === 'claude' ? claudeSnap : undefined;
        if (snap) cache.set(provider, snap);
        return snap;
      },
      refresh: async provider => {
        if (provider === 'claude') claudeScans++;
        const snap = provider === 'claude' ? claudeSnap : codexSnap;
        cache.set(provider, snap);
        return snap;
      },
      invalidate: provider => cache.delete(provider),
      cancel() {},
      dispose() {},
    };
  };

  let prefs = { ...defaultAnalyticsPreferences(), autoRefreshExplorer: false };
  const archiveStore = new AnalyticsArchiveStore(join(dir, 'analytics'));
  const analytics = new AnalyticsPanel('extension', () => true, {
    createReader,
    state: {
      preferences: async () => prefs,
      updatePreferences: async patch => { prefs = { ...prefs, ...patch }; return prefs; },
    },
    readAccounts: async () => [],
    evidence: { historyFor: async () => [], weeklyFor: async () => undefined },
    archiveStore,
    ownership: { resolveMyAccountKeys: async () => new Set(['codex:acct', 'claude:acct']) },
  });
  t.after(() => analytics.dispose());

  // 1. Export backup while Explorer is CLOSED still hydrates cached checkpoints and writes non-empty entries!
  await analytics.exportPortableBackup('overall');
  const exported = JSON.parse(await readFile(outPath, 'utf8'));
  assert.ok(exported.entries.length > 0);
  assert.ok(hydratedProviders.includes('codex') && hydratedProviders.includes('claude'));

  // 2. Open Explorer on Claude Settings and toggle enableContentAnalysis: true -> triggers scan backfill!
  hydratedProviders = [];
  analytics.open({ provider: 'claude', tab: 'settings' });
  opened.receive({ type: 'analytics:ready' });
  await setImmediate();
  assert.equal(claudeScans, 0);
  opened.receive({ type: 'analytics:patchPreferences', patch: { enableContentAnalysis: true } });
  await setImmediate();
  await setImmediate();
  assert.equal(claudeScans, 1);

  // 3. Import backup while Explorer is visible on Settings switches to Export tab BEFORE posting importPreview!
  await analytics.importPortableBackup();
  const navIdx = opened.posted.findLastIndex(m => m.type === 'analytics:navigate' && m.tab === 'export');
  const previewIdx = opened.posted.findLastIndex(m => m.type === 'analytics:importPreview');
  assert.ok(navIdx >= 0 && previewIdx > navIdx);

  // 4. Switching to Compare hydrates unvisited providers and posts analytics:compare + crossProjects!
  opened.receive({ type: 'analytics:selectProvider', provider: 'compare' });
  await setImmediate();
  await setImmediate();
  const compareMsg = opened.posted.findLast(m => m.type === 'analytics:compare');
  assert.ok(compareMsg?.compare.providers.some(p => p.provider === 'codex'));
  assert.ok(compareMsg?.compare.providers.some(p => p.provider === 'claude'));
});

test('Wave 4 B7 & B8: 365d heatmap honors timezone, summary filters sessions by period, and Claude savings/churn formulas are exact', () => {
  // B7: 2026-03-20T01:00:00Z is still 2026-03-19 in America/Los_Angeles (UTC-7).
  const now = Date.UTC(2026, 2, 20, 1, 0, 0);
  const exporter = new SvgArtifactExporter(() => now);
  const snapshot = sampleSnapshot('claude', {
    buckets: {
      '2026-03-20T00': sampleSnapshot('claude').buckets[Object.keys(sampleSnapshot('claude').buckets)[0]],
    },
    sessionRows: [
      {
        sessionKey: 'today-session',
        role: 'main',
        lastActiveAt: '2026-03-20T00:30:00.000Z',
        usage: emptyUsageBucket(),
      },
      {
        sessionKey: 'old-session',
        role: 'main',
        lastActiveAt: '2026-03-01T12:00:00.000Z',
        usage: emptyUsageBucket(),
      },
    ],
  });

  const heatmap = exporter.preview({
    snapshots: [snapshot],
    options: { provider: 'claude', period: 'all', kind: 'activity-heatmap', format: 'svg', rangeDays: 365, timeZone: 'America/Los_Angeles' },
    preferences: defaultAnalyticsPreferences(),
    dataRevision: 1,
    pricingRevision: 1,
  });
  assert.match(heatmap.content, /2026-03-19:/);
  assert.doesNotMatch(heatmap.content, /2026-03-20:/);

  const todayJson = JSON.parse(exporter.preview({
    snapshots: [snapshot],
    options: { provider: 'claude', period: 'today', kind: 'summary-table', format: 'json', timeZone: 'America/Los_Angeles' },
    preferences: defaultAnalyticsPreferences(),
    dataRevision: 1,
    pricingRevision: 1,
  }).content);
  assert.equal(todayJson.providers[0].sessions, 1);

  // B8: Sonnet 4 exact rates ($3/1M input, $15/1M output, $0.30/1M cacheRead, $3.75/1M cacheWrite5m)
  // 100k input ($0.30) + 1M cacheRead ($0.30) + 200k write5m ($0.75) + 50k output ($0.75) = $2.10.
  // True realized cache savings = 1M * $3.00 * 0.9 = $2.70; true cache write cost = $0.75.
  const report = buildProviderInsights(snapshot, { period: '30d', timeZone: 'UTC', now });
  assert.equal(report.claudeEfficiency?.realizedCacheSavingsUsd, 2.70);
  const churnCard = report.rules.find(card => card.rule === 'cache-churn-bill');
  assert.equal(churnCard?.evidence?.estimatedUsd, 0.75);
});

test('Wave 4 review fixes: stray prose quote in advice JSON, handleMutation flags, Compare lifecycle, and single oversized zst budget', async t => {
  // 1. Stray double quote before unfenced JSON does not break extractJsonObjectCandidates.
  const snapshot = sampleSnapshot('claude');
  const report = buildProviderInsights(snapshot, { period: '30d', timeZone: 'UTC', now: Date.UTC(2026, 2, 20) });
  const prefs = {
    ...defaultAnalyticsPreferences(),
    advice: { enabled: true, provider: 'openai-compatible', model: 'gpt-4.1-mini', maxTokens: 512 },
  };
  const orchestrator = new AdviceOrchestrator(
    { get: async () => 'sk-test', set: async () => undefined, delete: async () => undefined },
    async () => new Response(JSON.stringify({
      choices: [{
        message: {
          content: 'Avoid 10" log bloat. {"recommendations":[{"id":"r1","title":"Tighten context","category":"cache","summary":"Shorten prompts."}]}',
        },
      }],
    }), { status: 200 }),
  );
  const seal = orchestrator.prepare({
    provider: 'claude', mode: 'advice', includePromptSamples: false, report, preferences: prefs, sourceRevision: 1,
  });
  const adviceResult = await orchestrator.send(seal.sealId, prefs, 1);
  assert.equal(adviceResult.status, 'ok');
  assert.equal(adviceResult.recommendations?.length, 1);
  assert.equal(adviceResult.recommendations?.[0]?.title, 'Tighten context');

  // 2 & 3. Compare opens with preferences loaded, cancels all providers on stopRefresh,
  // and handleMutation processes adviceChanged + importedChanged even when preferencesChanged is true.
  const root = await tempDirectory(t, 'agentdeck-wave4-review-');
  const state = new AnalyticsStateStore(root);
  await state.updatePreferences({ displayCurrency: 'EUR' });

  let opened = panelFixture();
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 },
    window: {
      createWebviewPanel: () => opened.panel,
    },
    Uri: { joinPath: (...parts) => parts.map(String).join('/') },
  });

  const cancelled = [];
  let releaseRefresh;
  const archiveStore = new AnalyticsArchiveStore(root);
  const analytics = new AnalyticsPanel('/ext', () => true, {
    state,
    archiveStore,
    ownership: { resolveMyAccountKeys: async () => new Set() },
    createReader: () => ({
      snapshot: () => undefined,
      hydrate: async () => undefined,
      refresh: () => new Promise(resolve => { releaseRefresh = () => resolve(undefined); }),
      cancel: provider => { cancelled.push(provider); },
      invalidate: () => undefined,
      dispose: () => undefined,
    }),
    readAccounts: async () => [],
  });
  t.after(() => analytics.dispose());

  // Switch immediately to Compare before initial preferences load completes -> startCompareHydration loads and posts analytics:preferences
  analytics.open({});
  opened.receive({ type: 'analytics:ready' });
  opened.receive({ type: 'analytics:selectProvider', provider: 'compare' });
  await eventually(() =>
    opened.posted.some(m => m.type === 'analytics:preferences' && m.preferences.displayCurrency === 'EUR'));

  // Manual Compare refresh followed by switching provider cancels all providers
  opened.receive({ type: 'analytics:refresh' });
  await eventually(() => Boolean(releaseRefresh));
  opened.receive({ type: 'analytics:selectProvider', provider: 'codex' });
  if (releaseRefresh) releaseRefresh();
  assert.ok(cancelled.includes('codex') && cancelled.includes('claude') && cancelled.includes('antigravity'));

  // handleMutation with preferencesChanged + adviceChanged + importedChanged does not skip advice/imported
  opened.receive({ type: 'analytics:selectProvider', provider: 'compare' });
  await eventually(() => opened.posted.some(m => m.type === 'analytics:crossProjects'));
  const beforeCross = opened.posted.filter(m => m.type === 'analytics:crossProjects').length;
  analytics.handleMutation({ providers: ['codex'], preferencesChanged: true, adviceChanged: true, importedChanged: true });
  await eventually(() => opened.posted.filter(m => m.type === 'analytics:crossProjects').length > beforeCross);

  // 4. Single oversized .jsonl.zst file scanned completely when bytesRead === 0 does not set budgetExhausted
  if (hasNativeZstd()) {
    const zstDir = join(root, 'zst-single');
    await mkdir(zstDir, { recursive: true });
    const payload = `${JSON.stringify({ type: 'session_meta', payload: { id: 's1', timestamp: '2026-03-20T00:00:00.000Z' } })}\n`;
    const compressed = zlib.zstdCompressSync(Buffer.from(payload, 'utf8'));
    await writeFile(join(zstDir, 'rollout-1.jsonl.zst'), compressed);
    const result = await scanAnalyticsLogs({
      root: zstDir,
      files: [{ relativePath: 'rollout-1.jsonl.zst', handle: '3'.repeat(64) }],
      previous: {},
      maxBytes: Math.max(1, compressed.length - 1),
      codex: { previous: {} },
    }, new AbortController().signal, () => undefined);
    assert.equal(result.budgetExhausted, false);
  }
});
