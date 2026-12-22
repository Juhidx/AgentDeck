'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { mkdir, readdir, readFile, stat, symlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { setImmediate } = require('node:timers/promises');
const { promisify } = require('node:util');
const { JSDOM } = require('jsdom');

const { ClaudeAnalyticsCollector } = require('../dist/runtime/analytics/claude.js');
const { CodexAnalyticsCollector } = require('../dist/runtime/analytics/codex.js');
const { UsageAnalyticsCoordinator } = require('../dist/runtime/analytics/coordinator.js');
const { createImportedUsageOverlay, overlayImportedUsage } = require('../dist/runtime/analytics/imported-overlay.js');
const { AnalyticsIndexStore } = require('../dist/runtime/analytics/index-store.js');
const { scanAnalyticsLogs } = require('../dist/runtime/analytics/log-scan.js');
const { AnalyticsArchiveStore } = require('../dist/runtime/analytics/portable-archive.js');
const { PortableUsageExtractor } = require('../dist/runtime/analytics/portable-extractor.js');
const { CrossProviderProjectAggregator } = require('../dist/runtime/analytics/project-aggregator.js');
const { AccountOwnershipResolver, GitProjectResolver, resolvePortableProjectKeySync } = require('../dist/runtime/analytics/project-identity.js');
const { UsageAnalyticsRegistry } = require('../dist/runtime/analytics/registry.js');
const { AnalyticsStateStore } = require('../dist/runtime/analytics/state.js');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences.js');
const { parseAnalyticsWebviewMessage } = require('../dist/shared/analytics-rpc.js');
const { eventually, tempDirectory } = require('./helpers/fixture.cjs');
const { EventEmitter, loadExtensionModule } = require('./helpers/vscode.cjs');

const execFileAsync = promisify(execFile);

function webviewPanelFixture() {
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
      cspSource: 'vscode-webview://fixture',
      html: '',
      options: undefined,
      asWebviewUri: uri => uri,
      postMessage: message => { posted.push(structuredClone(message)); return Promise.resolve(true); },
      onDidReceiveMessage: messages.event,
    },
  };
  return { panel, posted, receive: message => messages.fire(message) };
}

function directWorker() {
  return {
    scan: (request, signal, onProgress) => scanAnalyticsLogs(request, signal, onProgress),
  };
}

function makeCodexRolloutLines(sessionId, cwd, timestamp, inputTokens, outputTokens, model = 'gpt-5.3-codex') {
  return [
    JSON.stringify({
      timestamp,
      type: 'session_meta',
      payload: { id: sessionId, timestamp, cwd, chatgpt_account_id: 'workspace', chatgpt_user_id: 'dev-a-codex', originator: 'codex_cli_rs' },
    }),
    JSON.stringify({
      timestamp,
      type: 'turn_context',
      payload: { turn_id: `turn-${sessionId}-1`, cwd, model },
    }),
    JSON.stringify({
      timestamp,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        turn_id: `turn-${sessionId}-1`,
        info: {
          last_token_usage: { input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: outputTokens, reasoning_output_tokens: 0 },
          total_token_usage: { input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: outputTokens, reasoning_output_tokens: 0 },
        },
      },
    }),
  ].join('\n') + '\n';
}

function makeClaudeTranscriptLines(sessionId, cwd, timestamp, inputTokens, outputTokens, model = 'claude-sonnet-4-6') {
  return [
    JSON.stringify({
      type: 'assistant',
      timestamp,
      sessionId,
      account_uuid: 'dev-a-claude',
      requestId: `req-${sessionId}-1`,
      cwd,
      message: {
        id: `msg-${sessionId}-1`,
        model,
        usage: {
          input_tokens: inputTokens,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: outputTokens,
        },
      },
    }),
  ].join('\n') + '\n';
}

async function createFakeGitRepo(root, name, remoteUrl) {
  const repoDir = join(root, name);
  await mkdir(join(repoDir, '.git'), { recursive: true });
  await writeFile(
    join(repoDir, '.git', 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${remoteUrl}\n`,
    'utf8',
  );
  return repoDir;
}

test('Wave 5 B3: Real Git repo through Claude and Codex collectors emits portable git: keys, unsalted session digests, and syncs .agentdeck/usage.json', async t => {
  const root = await tempDirectory(t, 'agentdeck-wave5-git-');
  const repoDir = await createFakeGitRepo(root, 'AgentDeck', 'git@github.com:Juhidx/AgentDeck.git');
  const subDir = join(repoDir, 'packages', 'core');
  await mkdir(subDir, { recursive: true });
  const expectedProjectKey = GitProjectResolver.projectKeyFromRemote('https://github.com/juhidx/agentdeck.git');

  // Set up linked worktree pointing at AgentDeck/.git/worktrees/wt-1.
  const wtGitDir = join(repoDir, '.git', 'worktrees', 'wt-1');
  const wtDir = join(root, 'AgentDeck-wt');
  await mkdir(wtGitDir, { recursive: true });
  await mkdir(wtDir, { recursive: true });
  await writeFile(join(wtGitDir, 'commondir'), '../..\n', 'utf8');
  await writeFile(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');

  // Write real Codex and Claude logs referencing the repo and worktree.
  const codexHomeDir = join(root, 'codex-home');
  const codexSessionsDir = join(codexHomeDir, 'sessions', '2026', '03', '20');
  await mkdir(codexSessionsDir, { recursive: true });
  await writeFile(
    join(codexSessionsDir, 'rollout-pc1.jsonl'),
    makeCodexRolloutLines('codex-sess-alpha', subDir, '2026-03-20T10:15:00.000Z', 1000, 500),
    'utf8',
  );

  const claudeHomeDir = join(root, 'claude-home');
  const claudeProjDir = join(claudeHomeDir, 'projects', 'agentdeck');
  await mkdir(claudeProjDir, { recursive: true });
  await writeFile(
    join(claudeProjDir, 'claude-sess-beta.jsonl'),
    makeClaudeTranscriptLines('claude-sess-beta', wtDir, '2026-03-20T10:20:00.000Z', 2000, 1000),
    'utf8',
  );

  const analyticsDir = join(root, 'analytics');
  const state = new AnalyticsStateStore(analyticsDir);
  const store = new AnalyticsIndexStore(analyticsDir);
  const worker = directWorker();

  const codexCollector = new CodexAnalyticsCollector({ home: codexHomeDir, state, store, worker });
  const claudeCollector = new ClaudeAnalyticsCollector({ homes: () => [claudeHomeDir], state, store, worker });
  const coordinator = new UsageAnalyticsCoordinator(new UsageAnalyticsRegistry([codexCollector, claudeCollector]));
  t.after(() => coordinator.dispose());

  const codexSnap = await coordinator.refresh('codex');
  const claudeSnap = await coordinator.refresh('claude');

  // Both providers preserve the canonical unsalted git:<24-hex> key and unsalted 24-hex session digest.
  const codexSlice = Object.values(codexSnap.buckets['2026-03-20T10'].byProjectHandle)[0];
  const claudeSlice = Object.values(claudeSnap.buckets['2026-03-20T10'].byProjectHandle)[0];
  assert.equal(codexSlice.label, 'AgentDeck');
  assert.equal(codexSlice.portableKey, expectedProjectKey);
  assert.equal(claudeSlice.label, 'AgentDeck');
  assert.equal(claudeSlice.portableKey, expectedProjectKey);
  assert.equal(codexSnap.sessionRows[0].portableSessionDigest, AccountOwnershipResolver.entryDigest('codex', 'codex-sess-alpha'));
  assert.equal(claudeSnap.sessionRows[0].portableSessionDigest, AccountOwnershipResolver.entryDigest('claude', 'claude-sess-beta'));

  // Zero raw paths or remote URLs leak into snapshots.
  assert.doesNotMatch(JSON.stringify({ codexSnap, claudeSnap }), /github\.com|Juhidx|packages|worktrees|gitdir/u);

  // PortableUsageExtractor emits git:<24-hex> keys so syncProjectLedger writes owned entries to .agentdeck/usage.json!
  const myCodexKey = AccountOwnershipResolver.ownerAccountKey('codex', JSON.stringify(['workspace', 'dev-a-codex']));
  const myClaudeKey = AccountOwnershipResolver.ownerAccountKey('claude', 'dev-a-claude');
  const myAccountKeys = new Set([myCodexKey, myClaudeKey]);
  const entries = new PortableUsageExtractor().extract([codexSnap, claudeSnap], '1111111111111111', myAccountKeys);
  assert.equal(entries.length, 2);
  assert.ok(entries.every(entry => entry.projectKey === expectedProjectKey));
  assert.ok(entries.every(entry => entry.projectLabel === 'AgentDeck'));
  assert.ok(entries.every(entry => entry.sessions === 1));

  // Seed a foreign entry in .agentdeck/usage.json, enable ledger, and sync.
  const archive = new AnalyticsArchiveStore(analyticsDir);
  const foreignEntry = {
    entryDigest: AccountOwnershipResolver.entryDigest('claude', 'teammate-session'),
    ownerAccountKey: AccountOwnershipResolver.ownerAccountKey('claude', 'teammate-id'),
    originId: '9999999999999999',
    provider: 'claude',
    utcBucket: '2026-03-19T12',
    model: 'claude-sonnet-4-6',
    projectKey: expectedProjectKey,
    projectLabel: 'AgentDeck',
    turns: 3,
    sessions: 1,
    inputTokens: 4000,
    outputTokens: 1000,
    cacheReadTokens: 0,
    pricedTokens: 5000,
    totalTokens: 5000,
    costUsd: 2.5,
  };
  await mkdir(join(repoDir, '.agentdeck'), { recursive: true });
  await archive.exportProject({ projectKey: expectedProjectKey, label: 'AgentDeck' }, [foreignEntry], join(repoDir, '.agentdeck', 'usage.json'));
  await archive.setLedgerEnabled(repoDir, true);

  const synced = await archive.syncProjectLedger(repoDir, entries, myAccountKeys);
  assert.equal(synced.status, 'synced');
  assert.equal(synced.ownedEntries, 2);
  assert.equal(synced.preservedForeignEntries, 1);

  const ledger = await archive.readProjectLedger(repoDir);
  assert.equal(ledger.entries.length, 3);
  assert.deepEqual(ledger.entries.find(entry => entry.entryDigest === foreignEntry.entryDigest), foreignEntry);
});

test('Wave 5 B3: Multi-PC same-UTC-hour sessions union cleanly with zero loss, reinstall duplicates zero, multi-account disambiguates, and bucket sessions do not inflate', async t => {
  const root = await tempDirectory(t, 'agentdeck-wave5-union-');
  const repoDir = await createFakeGitRepo(root, 'AgentDeck', 'https://github.com/Juhidx/AgentDeck.git');

  // PC 1 and PC 2 work on the SAME repo, SAME model, SAME UTC hour with distinct rollout IDs and distinct salts/origins.
  const pc1CodexHome = join(root, 'pc1-codex');
  const pc2CodexHome = join(root, 'pc2-codex');
  await mkdir(join(pc1CodexHome, 'sessions', '2026', '03', '20'), { recursive: true });
  await mkdir(join(pc2CodexHome, 'sessions', '2026', '03', '20'), { recursive: true });
  await writeFile(
    join(pc1CodexHome, 'sessions', '2026', '03', '20', 'rollout-1.jsonl'),
    makeCodexRolloutLines('sess-pc1', repoDir, '2026-03-20T10:05:00.000Z', 1000, 500),
    'utf8',
  );
  await writeFile(
    join(pc2CodexHome, 'sessions', '2026', '03', '20', 'rollout-2.jsonl'),
    makeCodexRolloutLines('sess-pc2', repoDir, '2026-03-20T10:40:00.000Z', 2000, 1000),
    'utf8',
  );

  const pc1Dir = join(root, 'pc1-analytics');
  const pc2Dir = join(root, 'pc2-analytics');
  const reinstallDir = join(root, 'reinstall-analytics');
  const worker = directWorker();

  const collectCodex = async (codexHomeDir, analyticsDir) => {
    const collector = new CodexAnalyticsCollector({
      home: codexHomeDir,
      state: new AnalyticsStateStore(analyticsDir),
      store: new AnalyticsIndexStore(analyticsDir),
      worker,
    });
    const coordinator = new UsageAnalyticsCoordinator(new UsageAnalyticsRegistry([collector]));
    try {
      return await coordinator.refresh('codex');
    } finally {
      coordinator.dispose();
    }
  };

  const pc1Snap = await collectCodex(pc1CodexHome, pc1Dir);
  const pc2Snap = await collectCodex(pc2CodexHome, pc2Dir);
  // Simulated reinstall on PC 1 with brand-new analytics directory (new salt.key + new origin.id).
  const reinstallSnap = await collectCodex(pc1CodexHome, reinstallDir);

  const acctPrimary = AccountOwnershipResolver.ownerAccountKey('codex', 'acct-primary');
  const acctSecondary = AccountOwnershipResolver.ownerAccountKey('codex', JSON.stringify(['workspace', 'dev-a-codex']));
  const multiKeys = new Set([acctPrimary, acctSecondary]);
  const activeMap = new Map([['codex', acctSecondary]]);

  const extractor = new PortableUsageExtractor();
  // Logged-in account selection must not change the recorded owner.
  const pc1Entries = extractor.extract([pc1Snap], '1111111111111111', multiKeys, activeMap);
  const pc2Entries = extractor.extract([pc2Snap], '2222222222222222', multiKeys, activeMap);
  const reinstallEntries = extractor.extract([reinstallSnap], '3333333333333333', multiKeys, activeMap);
  const switched = extractor.extract([pc1Snap], '1111111111111111', multiKeys, new Map([['codex', acctPrimary]]));
  assert.deepEqual(switched, pc1Entries);
  assert.deepEqual(extractor.extract([pc1Snap], '1111111111111111', new Set([acctPrimary])), []);
  const missing = structuredClone(pc1Snap);
  delete missing.sessionRows[0].portableOwner;
  const ambiguousEntries = extractor.extract([missing], '1111111111111111', multiKeys, activeMap);

  assert.equal(pc1Entries[0].ownerAccountKey, acctSecondary);
  assert.equal(ambiguousEntries[0].ownerAccountKey, 'unattributed');
  assert.notEqual(pc1Entries[0].entryDigest, pc2Entries[0].entryDigest);
  assert.equal(pc1Entries[0].entryDigest, reinstallEntries[0].entryDigest);

  // Importing PC 1 + PC 2 backup against reinstalled PC 1 adds PC 2 and skips PC 1 with 0% loss and 0% duplication!
  const archive = new AnalyticsArchiveStore(reinstallDir);
  const backupFile = join(root, 'combined-backup.json');
  await archive.exportOverall([...pc1Entries, ...pc2Entries], backupFile);
  const bundle = await archive.readBundleFile(backupFile);
  const preview = await archive.previewImport(bundle, multiKeys, reinstallEntries);
  assert.equal(preview.addedCells, 1);
  assert.equal(preview.skippedDuplicates, 1);
  assert.equal(preview.updatedCells, 0);

  await archive.commitImport(preview.importSealId, 'keep-higher');
  const imported = await archive.loadImported();
  const [combined] = new CrossProviderProjectAggregator().aggregate({
    myEntries: [...reinstallEntries, ...imported.entries],
    myAccountKeys: multiKeys,
  });
  assert.equal(combined.myUsage.combined.processedTokens, 4500); // 1500 + 3000
  assert.equal(combined.myUsage.combined.sessions, 2);

  // Bucket-only fallback path apportions bucket.sessions cleanly without Math.max(1, ...) inflation.
  const multiSliceSnap = {
    provider: 'claude',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets: {
      '2026-03-20T10': {
        turns: 6,
        sessions: 1,
        inputTokens: 3000,
        outputTokens: 3000,
        cacheReadTokens: 0,
        pricedTokens: 6000,
        totalTokens: 6000,
        costUsd: 0.6,
        byModel: {
          'claude-sonnet-4-6': { tokens: 3000, turns: 3, costUsd: 0.3 },
          'claude-haiku-4-5': { tokens: 2000, turns: 2, costUsd: 0.2 },
          'claude-opus-4-6': { tokens: 1000, turns: 1, costUsd: 0.1 },
        },
        byProjectHandle: {
          a: { label: 'Alpha', tokens: 4000, turns: 4, costUsd: 0.4, pricedTokens: 4000 },
          b: { label: 'Beta', tokens: 2000, turns: 2, costUsd: 0.2, pricedTokens: 2000 },
        },
      },
    },
  };
  const bucketEntries = extractor.extract([multiSliceSnap], '4444444444444444', new Set());
  assert.equal(bucketEntries.length, 6);
  assert.equal(bucketEntries.reduce((sum, entry) => sum + entry.sessions, 0), 1);
});

test('Wave 5 B9: Single-provider imported backup overlay merges historical sessions into live snapshots with zero duplication and zero foreign leakage', async t => {
  const root = await tempDirectory(t, 'agentdeck-wave5-overlay-');
  const analyticsDir = join(root, 'analytics');
  const expectedProjectKey = GitProjectResolver.projectKeyFromRemote('https://github.com/Juhidx/AgentDeck.git');
  const myKey = AccountOwnershipResolver.ownerAccountKey('codex', 'my-codex-id');
  const foreignKey = AccountOwnershipResolver.ownerAccountKey('codex', 'foreign-codex-id');
  const myAccountKeys = new Set([myKey]);

  const liveSessionDigest = AccountOwnershipResolver.entryDigest('codex', 'live-session-1');
  const liveHandle = 'a'.repeat(64);
  const liveSnapshot = {
    provider: 'codex',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets: {
      '2026-03-20T10': {
        turns: 2,
        sessions: 1,
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 0,
        pricedTokens: 1500,
        totalTokens: 1500,
        costUsd: 0.75,
        byModel: { 'gpt-5.3-codex': { tokens: 1500, turns: 2, costUsd: 0.75 } },
        byProjectHandle: {
          [liveHandle]: { label: 'AgentDeck', portableKey: expectedProjectKey, tokens: 1500, turns: 2, costUsd: 0.75, pricedTokens: 1500 },
        },
      },
    },
    apiEquivalentCost: { usd: 0.75, pricedTokens: 1500, totalTokens: 1500, pricingCoverage: 1 },
    sessionRows: [{
      sessionKey: 'b'.repeat(32),
      portableOwner: myKey, portableSessionDigest: liveSessionDigest,
      role: 'root',
      startedAt: '2026-03-20T10:00:00.000Z',
      lastActiveAt: '2026-03-20T10:05:00.000Z',
      usage: {
        turns: 2,
        sessions: 1,
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 0,
        pricedTokens: 1500,
        totalTokens: 1500,
        costUsd: 0.75,
        byModel: { 'gpt-5.3-codex': { tokens: 1500, turns: 2, costUsd: 0.75 } },
        byProjectHandle: {
          [liveHandle]: { label: 'AgentDeck', portableKey: expectedProjectKey, tokens: 1500, turns: 2, costUsd: 0.75, pricedTokens: 1500 },
        },
      },
    }],
  };

  const liveExtracted = new PortableUsageExtractor().extract([liveSnapshot], '1111111111111111', myAccountKeys);
  const historicalEntry = {
    entryDigest: AccountOwnershipResolver.entryDigest('codex', 'pruned-jan-session'),
    ownerAccountKey: myKey,
    originId: '1111111111111111',
    provider: 'codex',
    utcBucket: '2026-01-15T09',
    model: 'gpt-5.3-codex',
    projectKey: expectedProjectKey,
    projectLabel: 'AgentDeck',
    turns: 4,
    sessions: 1,
    inputTokens: 3000,
    outputTokens: 1000,
    cacheReadTokens: 0,
    pricedTokens: 4000,
    totalTokens: 4000,
    costUsd: 2.0,
  };
  const foreignEntry = {
    ...historicalEntry,
    entryDigest: AccountOwnershipResolver.entryDigest('codex', 'teammate-jan-session'),
    ownerAccountKey: foreignKey,
    totalTokens: 99_000,
    pricedTokens: 99_000,
    costUsd: 50.0,
  };

  // Pure function check: overlapping live entry adds 0, foreign adds 0, historical adds 4000 and reuses liveHandle!
  const overlaid = overlayImportedUsage(
    liveSnapshot,
    { entries: [historicalEntry, liveExtracted[0], foreignEntry], bucketFallbacks: [] },
    myAccountKeys,
  );
  assert.equal(overlaid.apiEquivalentCost.totalTokens, 5500);
  assert.equal(overlaid.apiEquivalentCost.usd, 2.75);
  assert.equal(overlaid.buckets['2026-03-20T10'].totalTokens, 1500);
  assert.equal(overlaid.buckets['2026-01-15T09'].totalTokens, 4000);
  assert.equal(overlaid.buckets['2026-01-15T09'].byProjectHandle[liveHandle].label, 'AgentDeck');
  assert.equal(overlaid.buckets['2026-01-15T09'].byProjectHandle[liveHandle].portableKey, expectedProjectKey);

  // Coordinator integration: snapshot() includes imported overlay, liveSnapshot() stays pure live,
  // and reapplyImportedOverlay() reflects clearing imported backups immediately.
  const archive = new AnalyticsArchiveStore(analyticsDir);
  const backupFile = join(root, 'backup.json');
  await archive.exportOverall([historicalEntry], backupFile);
  const preview = await archive.previewImport(await archive.readBundleFile(backupFile), myAccountKeys, liveExtracted);
  await archive.commitImport(preview.importSealId, 'keep-higher');

  const collector = {
    provider: 'codex',
    cached: async () => liveSnapshot,
    refresh: async () => liveSnapshot,
  };
  const ownership = { resolveMyAccountKeys: async () => myAccountKeys };
  const coordinator = new UsageAnalyticsCoordinator(
    new UsageAnalyticsRegistry([collector]),
    undefined,
    createImportedUsageOverlay(archive, ownership),
  );
  t.after(() => coordinator.dispose());

  const refreshed = await coordinator.refresh('codex');
  assert.equal(refreshed.apiEquivalentCost.totalTokens, 5500);
  assert.equal(coordinator.liveSnapshot('codex').apiEquivalentCost.totalTokens, 1500);

  await archive.clearImported();
  await coordinator.reapplyImportedOverlay();
  assert.equal(coordinator.snapshot('codex').apiEquivalentCost.totalTokens, 1500);
});

test('Wave 5 B3 CLI: archive export --project resolves both repo path and plain project name, and projects --combined reads .agentdeck/usage.json', async t => {
  const root = await tempDirectory(t, 'agentdeck-wave5-cli-');
  const agentdeckHome = join(root, 'agentdeck-home');
  const codexHomeDir = join(root, 'codex-home');
  const claudeHomeDir = join(root, 'claude-home');
  const repoDir = await createFakeGitRepo(root, 'AgentDeck', 'https://github.com/Juhidx/AgentDeck.git');
  const expectedProjectKey = GitProjectResolver.projectKeyFromRemote('https://github.com/Juhidx/AgentDeck.git');

  await mkdir(join(codexHomeDir, 'sessions', '2026', '03', '20'), { recursive: true });
  await writeFile(
    join(codexHomeDir, 'sessions', '2026', '03', '20', 'rollout-cli.jsonl'),
    makeCodexRolloutLines('cli-sess-1', repoDir, '2026-03-20T10:00:00.000Z', 1200, 800),
    'utf8',
  );

  // Seed .agentdeck/usage.json with a teammate entry to confirm CLI combined projects surfaces wholeProjectCost.
  const analyticsDir = join(agentdeckHome, 'analytics');
  const archive = new AnalyticsArchiveStore(analyticsDir);
  await mkdir(join(repoDir, '.agentdeck'), { recursive: true });
  await archive.exportProject(
    { projectKey: expectedProjectKey, label: 'AgentDeck' },
    [{
      entryDigest: AccountOwnershipResolver.entryDigest('claude', 'cli-foreign-1'),
      ownerAccountKey: AccountOwnershipResolver.ownerAccountKey('claude', 'teammate-cli'),
      originId: '5555555555555555',
      provider: 'claude',
      utcBucket: '2026-03-19T10',
      model: 'claude-sonnet-4-6',
      projectKey: expectedProjectKey,
      projectLabel: 'AgentDeck',
      turns: 2,
      sessions: 1,
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 0,
      pricedTokens: 1500,
      totalTokens: 1500,
      costUsd: 1.5,
    }],
    join(repoDir, '.agentdeck', 'usage.json'),
  );

  const cliPath = join(__dirname, '..', 'dist', 'runtime', 'cli.js');
  const env = {
    ...process.env,
    AGENTDECK_HOME: agentdeckHome,
    CODEX_HOME: codexHomeDir,
    CLAUDE_CONFIG_DIR: claudeHomeDir,
    HOME: join(root, 'empty-home'),
    USERPROFILE: join(root, 'empty-home'),
  };

  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'workspace', chatgpt_user_id: 'dev-a-codex' } };
  const idToken = 'fixture.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
  await writeFile(join(codexHomeDir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt',
    tokens: { account_id: 'workspace', id_token: idToken, access_token: 'fixture-access-token' } }));
  await execFileAsync(process.execPath, [cliPath, 'accounts', 'import', 'codex'], { env, cwd: repoDir });
  const outByPath = join(root, 'by-path.json');
  for (const selector of ['--project=', '--project=missing-project']) {
    await assert.rejects(execFileAsync(process.execPath, [
      cliPath, 'analytics', 'archive', 'export', selector, '--out', outByPath, '--json',
    ], { env, cwd: repoDir }));
    await assert.rejects(readFile(outByPath), { code: 'ENOENT' });
  }
  const resByPath = await execFileAsync(process.execPath, [
    cliPath, 'analytics', 'archive', 'export', '--project', repoDir, '--out', outByPath, '--json',
  ], { env, cwd: repoDir });
  const parsedPath = JSON.parse(resByPath.stdout);
  assert.equal(parsedPath.entries, 1);
  assert.equal(parsedPath.project.projectKey, expectedProjectKey);
  assert.equal(parsedPath.project.label, 'AgentDeck');

  const outByName = join(root, 'by-name.json');
  const resByName = await execFileAsync(process.execPath, [
    cliPath, 'analytics', 'archive', 'export', '--project', 'AgentDeck', '--out', outByName, '--json',
  ], { env, cwd: root });
  const parsedName = JSON.parse(resByName.stdout);
  assert.equal(parsedName.entries, 1);
  assert.equal(parsedName.project.projectKey, expectedProjectKey);
  assert.equal(parsedName.project.label, 'AgentDeck');

  const combinedRes = await execFileAsync(process.execPath, [
    cliPath, 'analytics', 'projects', '--combined', '--json',
  ], { env, cwd: repoDir });
  const combinedJson = JSON.parse(combinedRes.stdout);
  const project = combinedJson.projects.find(p => p.projectKey === expectedProjectKey);
  assert.ok(project);
  assert.equal(project.myUsage.combined.processedTokens, 2000);
  assert.ok(project.wholeProjectCost);
  assert.equal(project.wholeProjectCost.accountCount, 1);
  assert.equal(project.wholeProjectCost.combinedEstimatedCostUsd, 1.5);
});

test('Wave 5 B9 Explorer: Compare -> Projects reads workspace .agentdeck/usage.json, preserves real export label, and supports opt-in Sync to .agentdeck/usage.json', async t => {
  const root = await tempDirectory(t, 'agentdeck-wave5-explorer-');
  const repoDir = await createFakeGitRepo(root, 'AgentDeck', 'https://github.com/Juhidx/AgentDeck.git');
  const expectedProjectKey = GitProjectResolver.projectKeyFromRemote('https://github.com/Juhidx/AgentDeck.git');
  const analyticsDir = join(root, 'analytics');
  const exportOut = join(root, 'project-export.json');

  const myKey = AccountOwnershipResolver.ownerAccountKey('codex', 'explorer-user');
  const foreignKey = AccountOwnershipResolver.ownerAccountKey('claude', 'explorer-teammate');
  const archive = new AnalyticsArchiveStore(analyticsDir);

  // Seed teammate entry in workspace .agentdeck/usage.json (ledger NOT yet enabled for writes).
  await mkdir(join(repoDir, '.agentdeck'), { recursive: true });
  await archive.exportProject(
    { projectKey: expectedProjectKey, label: 'AgentDeck' },
    [{
      entryDigest: AccountOwnershipResolver.entryDigest('claude', 'teammate-ws-1'),
      ownerAccountKey: foreignKey,
      originId: '6666666666666666',
      provider: 'claude',
      utcBucket: '2026-03-18T11',
      model: 'claude-sonnet-4-6',
      projectKey: expectedProjectKey,
      projectLabel: 'AgentDeck',
      turns: 5,
      sessions: 1,
      inputTokens: 2000,
      outputTokens: 1000,
      cacheReadTokens: 0,
      pricedTokens: 3000,
      totalTokens: 3000,
      costUsd: 4.5,
    }],
    join(repoDir, '.agentdeck', 'usage.json'),
  );

  let warningDecision = undefined;
  const warningPrompts = [];
  const opened = webviewPanelFixture();
  const { AnalyticsPanel } = loadExtensionModule(t, 'analytics-panel', {
    ViewColumn: { Active: -1 },
    Uri: { file: p => ({ fsPath: p }), joinPath: (...parts) => parts.join('/') },
    window: {
      createWebviewPanel: () => opened.panel,
      showSaveDialog: async () => ({ fsPath: exportOut }),
      showWarningMessage: async (message, _options, ...buttons) => {
        warningPrompts.push({ message, buttons });
        return warningDecision;
      },
    },
  });

  const liveHandle = 'c'.repeat(64);
  const codexSnap = {
    provider: 'codex',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets: {
      '2026-03-20T10': {
        turns: 3,
        sessions: 1,
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 0,
        pricedTokens: 1500,
        totalTokens: 1500,
        costUsd: 1.25,
        byModel: { 'gpt-5.3-codex': { tokens: 1500, turns: 3, costUsd: 1.25 } },
        byProjectHandle: {
          [liveHandle]: { label: 'AgentDeck', portableKey: expectedProjectKey, tokens: 1500, turns: 3, costUsd: 1.25, pricedTokens: 1500 },
        },
      },
    },
    apiEquivalentCost: { usd: 1.25, pricedTokens: 1500, totalTokens: 1500, pricingCoverage: 1 },
    sessionRows: [{
      sessionKey: 'd'.repeat(32),
      portableOwner: myKey, portableSessionDigest: AccountOwnershipResolver.entryDigest('codex', 'explorer-sess-1'),
      role: 'root',
      startedAt: '2026-03-20T10:00:00.000Z',
      lastActiveAt: '2026-03-20T10:05:00.000Z',
      usage: {
        turns: 3,
        sessions: 1,
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 0,
        pricedTokens: 1500,
        totalTokens: 1500,
        costUsd: 1.25,
        byModel: { 'gpt-5.3-codex': { tokens: 1500, turns: 3, costUsd: 1.25 } },
        byProjectHandle: {
          [liveHandle]: { label: 'AgentDeck', portableKey: expectedProjectKey, tokens: 1500, turns: 3, costUsd: 1.25, pricedTokens: 1500 },
        },
      },
    }],
  };

  const prefs = { ...defaultAnalyticsPreferences(), autoRefreshExplorer: false };
  const panel = new AnalyticsPanel('extension', () => true, {
    createReader: () => ({
      snapshot: provider => (provider === 'codex' ? codexSnap : undefined),
      liveSnapshot: provider => (provider === 'codex' ? codexSnap : undefined),
      hydrate: async provider => (provider === 'codex' ? codexSnap : undefined),
      refresh: async provider => (provider === 'codex' ? codexSnap : undefined),
      invalidate() {},
      cancel() {},
      dispose() {},
    }),
    state: { preferences: async () => prefs, updatePreferences: async () => prefs },
    readAccounts: async () => [],
    evidence: { historyFor: async () => [], weeklyFor: async () => undefined },
    archiveStore: archive,
    ownership: { resolveMyAccountKeys: async () => new Set([myKey]) },
    workspaceRoots: () => [repoDir],
  });
  t.after(() => panel.dispose());

  // Validate RPC parser accepts valid projectKey and rejects unattributed/bad keys.
  assert.deepEqual(
    parseAnalyticsWebviewMessage({ type: 'analytics:syncProjectLedger', projectKey: expectedProjectKey }),
    { type: 'analytics:syncProjectLedger', projectKey: expectedProjectKey },
  );
  assert.equal(parseAnalyticsWebviewMessage({ type: 'analytics:syncProjectLedger', projectKey: 'unattributed' }), undefined);
  assert.equal(parseAnalyticsWebviewMessage({ type: 'analytics:syncProjectLedger', projectKey: '../escape' }), undefined);

  panel.open({ provider: 'codex', tab: 'today' });
  opened.receive({ type: 'analytics:ready' });
  await setImmediate();
  opened.receive({ type: 'analytics:selectProvider', provider: 'compare' });
  const crossMsg = await eventually(
    () => opened.posted.findLast(m => m.type === 'analytics:crossProjects'),
    { message: 'Compare -> Projects did not post analytics:crossProjects' },
  );
  const project = crossMsg.projects.find(p => p.projectKey === expectedProjectKey);
  assert.ok(project, 'Compare -> Projects must surface workspace Git project');
  assert.equal(project.label, 'AgentDeck');
  assert.ok(project.wholeProjectCost, 'Compare -> Projects must surface wholeProjectCost from workspace .agentdeck/usage.json');
  assert.equal(project.wholeProjectCost.combinedEstimatedCostUsd, 4.5);

  // Project export preserves real label 'AgentDeck' (never the 24-hex hash!).
  opened.receive({ type: 'analytics:exportBackup', scope: 'project', projectKey: expectedProjectKey });
  const exportedProject = await eventually(
    async () => {
      try {
        return JSON.parse(await readFile(exportOut, 'utf8'));
      } catch {
        return undefined;
      }
    },
    { message: 'Project export file was not written.' },
  );
  assert.equal(exportedProject.project.label, 'AgentDeck');
  assert.equal(exportedProject.project.projectKey, expectedProjectKey);
  assert.equal(exportedProject.entries.length, 1);

  // Render CompareView in JSDOM and click Sync to .agentdeck/usage.json button.
  const { window } = new JSDOM(opened.panel.webview.html, { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => window.close());
  const requests = [];
  window.acquireVsCodeApi = () => ({ postMessage: message => requests.push(structuredClone(message)), setState() {} });
  window.eval(readFileSync(join(__dirname, '../media/analytics/analytics.js'), 'utf8'));
  const send = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  const { document } = window;

  send({
    type: 'analytics:init',
    activeProvider: 'compare',
    activeAccountId: 'all',
    activeTab: 'today',
    accountsByProvider: { codex: [], claude: [], antigravity: [] },
    snapshots: { codex: codexSnap },
    preferences: prefs,
    capabilities: { codex: codexSnap.capabilities },
  });
  send(crossMsg);
  await new Promise(resolve => setTimeout(resolve, 20));
  document.querySelector('[data-focus-id="compare-section-projects"]').click();
  const syncButton = document.querySelector(`[data-focus-id="compare-sync-ledger-${expectedProjectKey}"]`);
  assert.ok(syncButton, 'Compare -> Projects must render Sync to .agentdeck/usage.json button');
  syncButton.click();
  const syncRequest = requests.at(-1);
  assert.deepEqual(syncRequest, { type: 'analytics:syncProjectLedger', projectKey: expectedProjectKey });

  // Declining opt-in modal leaves ledger disabled and preserves original teammate-only file.
  const beforeSize = (await stat(join(repoDir, '.agentdeck', 'usage.json'))).size;
  warningDecision = undefined;
  opened.receive(syncRequest);
  await eventually(
    () => warningPrompts.length >= 1,
    { message: 'Expected opt-in warning modal prompt.' },
  );
  assert.equal(warningPrompts.length, 1);
  assert.match(warningPrompts[0].message, /zero raw paths/i);
  assert.equal(await archive.isLedgerEnabled(repoDir), false);
  assert.equal((await stat(join(repoDir, '.agentdeck', 'usage.json'))).size, beforeSize);

  // Confirming opt-in modal enables ledger, writes owned entry, preserves foreign entry, and updates wholeProjectCost!
  warningDecision = 'Enable & Sync';
  opened.receive(syncRequest);
  const refreshedProject = await eventually(
    () => opened.posted
      .findLast(m => m.type === 'analytics:crossProjects')
      ?.projects.find(p => p.projectKey === expectedProjectKey && p.ledgerEnabled === true && p.wholeProjectCost?.accountCount === 2),
    { message: 'Expected refreshed crossProjects after enabling project ledger.' },
  );
  assert.equal(await archive.isLedgerEnabled(repoDir), true);
  const updatedLedger = await archive.readProjectLedger(repoDir);
  assert.equal(updatedLedger.entries.length, 2);
  assert.ok(updatedLedger.entries.some(entry => entry.ownerAccountKey === foreignKey));
  assert.ok(updatedLedger.entries.some(entry => entry.ownerAccountKey === myKey));

  assert.equal(refreshedProject.ledgerEnabled, true);
  assert.equal(refreshedProject.wholeProjectCost.accountCount, 2);
  assert.equal(refreshedProject.wholeProjectCost.combinedEstimatedCostUsd, 5.75);
  assert.ok(window);
});

test('Wave 5 review fixes: multi-day session buckets, residual unsessioned turns, multi-account overlay dedupe, symlink guard, and external repo sync', async t => {
  // 1. Multi-day session emits per-UTC-bucket entries (not collapsed into startedAt) and preserves unsessioned residual turns.
  const bucketDay1 = {
    turns: 2,
    sessions: 1,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    pricedTokens: 150,
    totalTokens: 150,
    costUsd: 0.5,
    byModel: { 'claude-sonnet-4': { tokens: 150, costUsd: 0.5, turns: 2 } },
    byProjectHandle: { p1: { label: 'repo-a', portableKey: 'git:github.com/org/repo-a', tokens: 150, costUsd: 0.5, turns: 2, pricedTokens: 150 } },
  };
  const bucketDay2Session = {
    turns: 3,
    sessions: 0,
    inputTokens: 200,
    outputTokens: 100,
    cacheReadTokens: 0,
    pricedTokens: 300,
    totalTokens: 300,
    costUsd: 1.0,
    byModel: { 'claude-sonnet-4': { tokens: 300, costUsd: 1.0, turns: 3 } },
    byProjectHandle: { p1: { label: 'repo-a', portableKey: 'git:github.com/org/repo-a', tokens: 300, costUsd: 1.0, turns: 3, pricedTokens: 300 } },
  };
  const bucketDay2Total = {
    turns: 4,
    sessions: 0,
    inputTokens: 260,
    outputTokens: 140,
    cacheReadTokens: 0,
    pricedTokens: 400,
    totalTokens: 400,
    costUsd: 1.25,
    byModel: { 'claude-sonnet-4': { tokens: 400, costUsd: 1.25, turns: 4 } },
    byProjectHandle: { p1: { label: 'repo-a', portableKey: 'git:github.com/org/repo-a', tokens: 400, costUsd: 1.25, turns: 4, pricedTokens: 400 } },
  };
  const sessionTotal = {
    turns: 5,
    sessions: 1,
    inputTokens: 300,
    outputTokens: 150,
    cacheReadTokens: 0,
    pricedTokens: 450,
    totalTokens: 450,
    costUsd: 1.5,
    byModel: { 'claude-sonnet-4': { tokens: 450, costUsd: 1.5, turns: 5 } },
    byProjectHandle: { p1: { label: 'repo-a', portableKey: 'git:github.com/org/repo-a', tokens: 450, costUsd: 1.5, turns: 5, pricedTokens: 450 } },
  };
  const snapshot = {
    provider: 'claude',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets: { '2026-03-01T10': bucketDay1, '2026-04-05T14': bucketDay2Total },
    sessionRows: [{
      sessionKey: 'sess-1',
      portableSessionDigest: 'a'.repeat(24),
      role: 'main',
      startedAt: '2026-03-01T10:15:00.000Z',
      lastActiveAt: '2026-04-05T14:20:00.000Z',
      usage: sessionTotal,
      usageByUtcBucket: { '2026-03-01T10': bucketDay1, '2026-04-05T14': bucketDay2Session },
    }],
  };
  const extracted = new PortableUsageExtractor().extract([snapshot], '1'.repeat(16), new Set(['claude:acct']));
  assert.equal(extracted.length, 3, 'expected 2 per-bucket session entries + 1 residual unsessioned bucket entry');
  assert.equal(extracted.filter(e => e.utcBucket === '2026-03-01T10').reduce((s, e) => s + e.totalTokens, 0), 150);
  assert.equal(extracted.filter(e => e.utcBucket === '2026-04-05T14').reduce((s, e) => s + e.totalTokens, 0), 400);
  assert.equal(extracted.reduce((s, e) => s + e.sessions, 0), 1);

  // 2. Multi-account ownedEntries sharing the same entryDigest collapse before overlay delta calculation.
  const sharedDigest = 'b'.repeat(24);
  const overlaid = overlayImportedUsage(
    {
      provider: 'claude',
      capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
      buckets: {},
      sessionRows: [],
    },
    {
      entries: [
        {
          entryDigest: sharedDigest,
          ownerAccountKey: 'unattributed',
          originId: '1'.repeat(16),
          provider: 'claude',
          utcBucket: '2026-04-05T14',
          model: 'claude-sonnet-4',
          projectKey: 'git:github.com/org/repo-a',
          projectLabel: 'repo-a',
          turns: 2,
          sessions: 1,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 0,
          pricedTokens: 150,
          totalTokens: 150,
          costUsd: 0.5,
        },
        {
          entryDigest: sharedDigest,
          ownerAccountKey: 'claude:acct',
          originId: '2'.repeat(16),
          provider: 'claude',
          utcBucket: '2026-04-05T14',
          model: 'claude-sonnet-4',
          projectKey: 'git:github.com/org/repo-a',
          projectLabel: 'repo-a',
          turns: 3,
          sessions: 1,
          inputTokens: 120,
          outputTokens: 60,
          cacheReadTokens: 0,
          pricedTokens: 180,
          totalTokens: 180,
          costUsd: 0.6,
        },
      ],
      bucketFallbacks: [],
    },
    new Set(['claude:acct']),
  );
  assert.equal(overlaid.buckets['2026-04-05T14']?.totalTokens, 180);
  assert.equal(overlaid.buckets['2026-04-05T14']?.turns, 3);

  // 3. Symlinked .git directory is rejected by readOriginRemoteSync / readOriginRemote.
  const dir = await tempDirectory(t, 'agentdeck-wave5-review-');
  const realGitDir = join(dir, 'real-git');
  await mkdir(realGitDir, { recursive: true });
  await writeFile(join(realGitDir, 'config'), '[remote "origin"]\n\turl = https://github.com/org/secret-repo.git\n');
  const spoofRepo = join(dir, 'spoof-repo');
  await mkdir(spoofRepo, { recursive: true });
  let linked = false;
  try {
    await symlink(realGitDir, join(spoofRepo, '.git'), 'junction');
    linked = true;
  } catch {
    // Skip symlink assertion on restricted Windows environments without symlink permission.
  }
  if (linked) {
    assert.equal(resolvePortableProjectKeySync(spoofRepo), undefined);
    const resolved = await new GitProjectResolver().resolve(spoofRepo);
    assert.ok(!resolved.projectKey.includes('secret-repo'));
  }

  // 4. External repo picked via showOpenDialog in syncProjectLedger() persists across collectWorkspaceLedgers().
  const extRepo = join(dir, 'external-repo');
  await mkdir(join(extRepo, '.git'), { recursive: true });
  await writeFile(join(extRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(extRepo, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/org/external-app.git\n');
  const expectedKey = GitProjectResolver.projectKeyFromRemote('https://github.com/org/external-app.git');
  const archive = new AnalyticsArchiveStore(join(dir, 'analytics'));
  const posted = [];
  const { AnalyticsExportArchiveController } = loadExtensionModule(t, 'analytics-panel-actions', {
    window: {
      showOpenDialog: async () => [{ fsPath: extRepo }],
      showWarningMessage: async () => 'Enable & Sync',
    },
  });
  const extSnap = {
    provider: 'codex',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets: {
      '2026-04-05T14': {
        turns: 2,
        sessions: 1,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        pricedTokens: 150,
        totalTokens: 150,
        costUsd: 0.75,
        byModel: { 'gpt-5': { tokens: 150, costUsd: 0.75, turns: 2 } },
        byProjectHandle: { pext: { label: 'external-app', portableKey: expectedKey, tokens: 150, costUsd: 0.75, turns: 2, pricedTokens: 150 } },
      },
    },
    sessionRows: [],
  };
  const myCodexKey = `codex:${'a'.repeat(24)}`;
  extSnap.sessionRows.push({ sessionKey: 'fixture', portableOwner: myCodexKey, portableSessionDigest: 'a'.repeat(24),
    startedAt: '2026-04-05T14:00:00Z', lastActiveAt: '2026-04-05T14:00:00Z', usage: extSnap.buckets['2026-04-05T14'] });
  const controller = new AnalyticsExportArchiveController(
    {
      isEnabled: () => true,
      currentSession: () => undefined,
      isVisible: () => true,
      post: (_session, message) => posted.push(message),
      snapshot: () => extSnap,
      collectLoadedSnapshots: () => [extSnap],
      collectLiveSnapshots: () => [extSnap],
      collectSnapshotsWithHydration: async () => [extSnap],
      showExportTab: () => undefined,
      loadInventory: () => undefined,
    },
    {},
    {},
    {},
    archive,
    { resolveMyAccountKeys: async () => new Set([myCodexKey]), resolveOwnership: async () => ({ myAccountKeys: new Set([myCodexKey]), activeAccountKeys: new Map([['codex', myCodexKey]]) }) },
    () => [],
  );
  const fakeSession = { ready: true, provider: 'compare', tab: 'today', revision: 1, pricingRevision: 1, preferences: defaultAnalyticsPreferences() };
  await controller.syncProjectLedger(fakeSession, expectedKey);
  const crossMsg = await eventually(
    () => posted.findLast(m => m.type === 'analytics:crossProjects'),
    { attempts: 50, interval: 50, message: 'Expected analytics:crossProjects message' },
  );
  const cross = crossMsg.projects.find(p => p.projectKey === expectedKey);
  assert.ok(cross, `Expected project ${expectedKey} in ${JSON.stringify(crossMsg.projects)}`);
  assert.equal(cross.ledgerEnabled, true);
});

test('Wave 5 re-review fixes: Claude pre-Wave-5 backfill with content analysis preserves portableSession and duplicate worktree ledgers deduplicate', async t => {
  // 1. Pre-Wave-5 Claude checkpoint upgraded with enableContentAnalysis: true retains newly scanned portableSession.
  const dir = await tempDirectory(t, 'agentdeck-wave5-rereview-');
  const claudeRoot = join(dir, 'claude-home');
  const projectDir = join(claudeRoot, 'projects', 'demo-proj');
  await mkdir(projectDir, { recursive: true });
  const transcriptPath = join(projectDir, 'sess-backfill.jsonl');
  await writeFile(transcriptPath, `${JSON.stringify({
    type: 'assistant',
    timestamp: '2026-04-05T14:00:00.000Z',
    sessionId: 'claude-sess-backfill-1',
    requestId: 'req-1',
    message: {
      id: 'msg-1',
      model: 'claude-sonnet-4-20250514',
      usage: { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      content: [{ type: 'text', text: 'Done.' }],
    },
  })}\n`);

  const state = new AnalyticsStateStore(join(dir, 'analytics'));
  const store = new AnalyticsIndexStore(join(dir, 'analytics'));
  const collector = new ClaudeAnalyticsCollector({
    state,
    store,
    homes: () => [claudeRoot],
    worker: { scan: (req, signal, onProgress) => scanAnalyticsLogs(req, signal, onProgress) },
  });
  const initial = await collector.refresh({ signal: new AbortController().signal, reportProgress: () => undefined });
  assert.equal(initial.sessionRows?.length, 1);
  assert.ok(initial.sessionRows?.[0]?.portableSessionDigest);

  // Strip Wave 5 fields from persisted checkpoint to simulate a pre-Wave-5 cache on disk, then enable content analysis.
  const analyticsDir = join(dir, 'analytics');
  const indexName = (await readdir(analyticsDir)).find(name => name.startsWith('claude-') && name.endsWith('.index.json'));
  assert.ok(indexName);
  const indexPath = join(analyticsDir, indexName);
  const legacyIndex = JSON.parse(await readFile(indexPath, 'utf8'));
  for (const file of Object.values(legacyIndex.files)) {
    delete file.claudePortableAttribution;
    delete file.claudeInputs;
    for (const row of file.claudeUsage ?? []) delete row.portableSession;
  }
  await writeFile(indexPath, JSON.stringify(legacyIndex), 'utf8');
  await state.updatePreferences({ enableContentAnalysis: true });

  const upgraded = await collector.refresh({ signal: new AbortController().signal, reportProgress: () => undefined });
  assert.equal(upgraded.sessionRows?.length, 1);
  assert.ok(upgraded.sessionRows?.[0]?.portableSessionDigest, 'expected portableSessionDigest after content-analysis upgrade');

  // 2. Duplicate worktree ledgers deduplicate ledgerAllEntries so wholeProjectCost is never doubled.
  const ledgerEntry = {
    entryDigest: 'c'.repeat(24),
    ownerAccountKey: `codex:${'d'.repeat(24)}`,
    originId: '1'.repeat(16),
    provider: 'codex',
    utcBucket: '2026-04-05T14',
    model: 'gpt-5',
    projectKey: 'git:a365b227c7cedf7f75a5a57e',
    projectLabel: 'demo-repo',
    turns: 2,
    sessions: 1,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    pricedTokens: 150,
    totalTokens: 150,
    costUsd: 2.5,
  };
  const bundle = {
    schemaVersion: 1,
    scope: 'project',
    exportedAt: '2026-04-05T15:00:00.000Z',
    originId: '1'.repeat(16),
    project: { projectKey: ledgerEntry.projectKey, label: ledgerEntry.projectLabel },
    entries: [ledgerEntry],
  };
  const aggregated = new CrossProviderProjectAggregator().aggregate({
    myEntries: [ledgerEntry],
    myAccountKeys: new Set([ledgerEntry.ownerAccountKey]),
    projectLedgers: [
      { bundle, ledgerEnabled: true },
      { bundle: structuredClone(bundle), ledgerEnabled: true },
    ],
  });
  assert.equal(aggregated.length, 1);
  assert.equal(aggregated[0].wholeProjectCost?.combinedEstimatedCostUsd, 2.5);
});
