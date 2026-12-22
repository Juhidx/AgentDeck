const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdir, readdir, readFile, stat, symlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { tempDirectory } = require('./helpers/fixture.cjs');

const {
  AnalyticsArchiveStore,
  AnalyticsIndexStore,
  AnalyticsMaintenance,
  AnalyticsStateStore,
  AnalyticsWorkerClient,
  AntigravityAnalyticsCollector,
  ClaudeAnalyticsCollector,
  CodexAnalyticsCollector,
  GitProjectResolver,
  MilestoneEvaluator,
  PortableUsageExtractor,
} = require('../dist/runtime/analytics');
const { createImportedUsageOverlay, overlayImportedUsage } = require('../dist/runtime/analytics/imported-overlay');
const { readBoundedTextSync } = require('../dist/runtime/files');
const { workspaceLabel } = require('../dist/runtime/project-label');
const { CopilotAuth } = require('../dist/runtime/quotas/copilot-auth');
const { CopilotQuotaCollector, normalizeCopilotQuota } = require('../dist/runtime/quotas/copilot');
const { CopilotPremiumHistory } = require('../dist/runtime/quotas/copilot-history');
const { readStoredSessions, storeSessionEvent } = require('../dist/runtime/session-store');
const { bucketInputStats } = require('../dist/shared/analytics-buckets');
const { buildProviderInsights } = require('../dist/shared/analytics-insights');
const { evaluateMilestones } = require('../dist/shared/analytics-milestones');

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'AgentDeck Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'AgentDeck Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
    },
  }).trim();
}

async function initGitRepo(dir, remoteUrl) {
  await mkdir(dir, { recursive: true });
  runGit(dir, ['init']);
  await writeFile(join(dir, 'README.md'), '# fixture\n');
  runGit(dir, ['add', 'README.md']);
  runGit(dir, ['commit', '-m', 'init']);
  if (remoteUrl) {
    runGit(dir, ['remote', 'add', 'origin', remoteUrl]);
  }
  return runGit(dir, ['rev-list', '--max-parents=0', 'HEAD']);
}

test('Wave 7 C1: portable identity, overlay deduplication, exportProject, and ledger sync stay invariant under flat and folder projectGrouping', async t => {
  const root = await tempDirectory(t, 'agentdeck-wave7-c1-');
  const repoDir = join(root, 'wave7-repo');
  const subDir = join(repoDir, 'packages', 'sub');
  const remoteUrl = 'https://github.com/example/wave7-repo.git';
  await initGitRepo(repoDir, remoteUrl);
  await mkdir(subDir, { recursive: true });

  const expectedKey = GitProjectResolver.projectKeyFromRemote(remoteUrl);
  assert.ok(expectedKey);

  // Seed Codex rollout in repo subdirectory.
  const codexHome = join(root, 'codex-home');
  const codexSessionDir = join(codexHome, 'sessions', '2026', '12', '10');
  await mkdir(codexSessionDir, { recursive: true });
  await writeFile(join(codexSessionDir, 'rollout-1.jsonl'), [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-12-10T10:00:00.000Z', payload: { id: 'codex-sess-1', cwd: subDir, chatgpt_account_id: 'org', chatgpt_user_id: 'user' } }),
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-10T10:00:01.000Z', payload: { model: 'gpt-5.4', turn_id: 'turn-1' } }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-10T10:00:02.000Z',
      payload: {
        type: 'token_count',
        turn_id: 'turn-1',
        info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 200 } },
      },
    }),
  ].join('\n') + '\n');

  // Seed Claude transcript in repo subdirectory.
  const claudeHome = join(root, 'claude-home');
  const claudeProjectsDir = join(claudeHome, 'projects', 'wave7-sub');
  await mkdir(claudeProjectsDir, { recursive: true });
  await writeFile(join(claudeProjectsDir, 'sess.jsonl'), JSON.stringify({
    type: 'assistant',
    sessionId: 'claude-sess-1', account_uuid: 'fixture-claude',
    cwd: subDir,
    timestamp: '2026-12-10T11:00:00.000Z',
    requestId: 'req-1',
    message: {
      id: 'msg-1',
      model: 'claude-sonnet-4-6',
      usage: { input_tokens: 400, cache_read_input_tokens: 600, output_tokens: 150 },
    },
  }) + '\n');

  // Seed Antigravity transcript + stored session label.
  const agHome = join(root, 'ag-home');
  const agLogs = join(agHome, 'brain', 'ag-conv-1', '.system_generated', 'logs');
  await mkdir(agLogs, { recursive: true });
  await writeFile(join(agLogs, 'transcript.jsonl'), JSON.stringify({
    type: 'PLANNER_RESPONSE',
    step_index: 1, oauth_sub: 'fixture-ag',
    created_at: '2026-12-10T12:00:00.000Z',
    model: 'gemini-2.5-pro',
    usage: { input_tokens: 300, cache_read_tokens: 200, output_tokens: 100 },
  }) + '\n');
  const agentDeckDir = join(root, 'agentdeck-home');
  await storeSessionEvent({
    provider: 'antigravity',
    sessionId: 'ag-conv-1',
    kind: 'agent.finished',
    occurredAt: '2026-12-10T12:00:00.000Z',
    sourceEvent: 'Stop',
    projectLabel: 'wave7-repo',
  }, agentDeckDir);

  const analyticsDir = join(root, 'analytics');
  const state = new AnalyticsStateStore(analyticsDir);
  const store = new AnalyticsIndexStore(analyticsDir);
  const worker = new AnalyticsWorkerClient();
  t.after(() => worker.dispose());

  const codex = new CodexAnalyticsCollector({ home: codexHome, state, store, worker });
  const claude = new ClaudeAnalyticsCollector({ homes: () => [claudeHome], state, store, worker });
  const ag = new AntigravityAnalyticsCollector({
    homes: () => [agHome],
    state,
    store,
    worker,
    readSessions: () => readStoredSessions(agentDeckDir),
  });

  const extractor = new PortableUsageExtractor();
  const { codexOwner, claudeOwner, antigravityOwner } = require('../dist/runtime/portable-owner');
  const accountKeys = new Set([codexOwner('org', 'user'), claudeOwner('fixture-claude'), antigravityOwner('fixture-ag')]);

  const refreshContext = () => ({ signal: new AbortController().signal, reportProgress() {} });
  await state.updatePreferences({ projectGrouping: 'repo' });
  const repoSnaps = await Promise.all([codex.refresh(refreshContext()), claude.refresh(refreshContext()), ag.refresh(refreshContext())]);
  const repoEntries = extractor.extract(repoSnaps, '1111111111111111', accountKeys);

  await state.updatePreferences({ projectGrouping: 'folder' });
  const folderSnaps = await Promise.all([codex.refresh(refreshContext()), claude.refresh(refreshContext()), ag.refresh(refreshContext())]);
  const folderEntries = extractor.extract(folderSnaps, '1111111111111111', accountKeys);

  await state.updatePreferences({ projectGrouping: 'flat' });
  const flatSnaps = await Promise.all([codex.refresh(refreshContext()), claude.refresh(refreshContext()), ag.refresh(refreshContext())]);
  const flatEntries = extractor.extract(flatSnaps, '1111111111111111', accountKeys);

  assert.equal(repoEntries.length, 3);
  assert.deepEqual(folderEntries, repoEntries, 'folder grouping must not alter portable entryDigests or projectKeys');
  assert.deepEqual(flatEntries, repoEntries, 'flat grouping must not alter portable entryDigests or projectKeys');

  // Verify display grouping still reflects user preference.
  const folderCodexLabels = Object.values(folderSnaps[0].buckets['2026-12-10T10'].byProjectHandle).map(p => p.label);
  assert.deepEqual(folderCodexLabels, ['sub']);
  const flatCodexLabels = Object.values(flatSnaps[0].buckets['2026-12-10T10'].byProjectHandle).map(p => p.label);
  assert.deepEqual(flatCodexLabels, ['All projects']);
  const flatClaudeLabels = Object.values(flatSnaps[1].buckets['2026-12-10T11'].byProjectHandle).map(p => p.label);
  assert.deepEqual(flatClaudeLabels, ['All projects']);
  const flatAgLabels = Object.values(flatSnaps[2].buckets['2026-12-10T12'].byProjectHandle).map(p => p.label);
  assert.deepEqual(flatAgLabels, ['All projects']);

  // Overlay same entries onto flat and folder Codex snapshots -> zero double-counting!
  const importedSame = { entries: repoEntries, bucketFallbacks: [] };
  const flatOverlaidSame = overlayImportedUsage(flatSnaps[0], importedSame, accountKeys);
  assert.equal(flatOverlaidSame.buckets['2026-12-10T10'].totalTokens, flatSnaps[0].buckets['2026-12-10T10'].totalTokens);
  const folderOverlaidSame = overlayImportedUsage(folderSnaps[0], importedSame, accountKeys);
  assert.equal(folderOverlaidSame.buckets['2026-12-10T10'].totalTokens, folderSnaps[0].buckets['2026-12-10T10'].totalTokens);

  // Overlay a historical imported Codex entry onto a flat snapshot -> stays folded under 'All projects' display handle.
  const historicalEntry = {
    ...repoEntries.find(entry => entry.provider === 'codex'),
    entryDigest: 'f'.repeat(24),
    utcBucket: '2026-12-09T09',
  };
  const flatWithHistory = overlayImportedUsage(
    flatSnaps[0],
    { entries: [...repoEntries, historicalEntry], bucketFallbacks: [] },
    accountKeys,
  );
  const histBucket = flatWithHistory.buckets['2026-12-09T09'];
  assert.ok(histBucket);
  assert.deepEqual(Object.values(histBucket.byProjectHandle).map(p => p.label), ['All projects']);
  assert.equal(Object.values(histBucket.portableByProjectHandle)[0].portableKey, expectedKey);

  // exportProject and syncProjectLedger work while flat grouping is active!
  const archive = new AnalyticsArchiveStore(analyticsDir);
  const projectOut = join(root, 'project-export.json');
  const exported = await archive.exportProject({ projectKey: expectedKey, label: 'wave7-repo' }, flatEntries, projectOut);
  assert.equal(exported.bundle.entries.length, 2, 'Codex + Claude repo entries must both match under flat grouping');

  await archive.setLedgerEnabled(repoDir, true);
  const synced = await archive.syncProjectLedger(repoDir, flatEntries, accountKeys);
  assert.equal(synced.status, 'synced');
  assert.equal(synced.ownedEntries, 2);

  // Fresh machine with 0 live buckets under projectGrouping: 'flat' still folds attributed imported entries under 'All projects'
  // while preserving canonical portableByProjectHandle and keeping unattributed separate.
  const emptyLiveCodex = {
    provider: 'codex',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets: {},
    sessionRows: [],
  };
  const unattributedImported = {
    ...historicalEntry,
    entryDigest: 'e'.repeat(24),
    projectKey: 'unattributed',
    projectLabel: 'Unattributed',
  };
  const flatFromEmpty = overlayImportedUsage(
    emptyLiveCodex,
    { entries: [historicalEntry, unattributedImported], bucketFallbacks: [] },
    accountKeys,
    undefined,
    'flat',
  );
  const emptyFlatBucket = flatFromEmpty.buckets['2026-12-09T09'];
  assert.ok(emptyFlatBucket);
  assert.deepEqual(
    Object.values(emptyFlatBucket.byProjectHandle).map(p => p.label).sort(),
    ['All projects', 'Unattributed'],
    'flat overlay on empty live snapshot must fold attributed projects under All projects and keep Unattributed separate',
  );
  assert.ok(
    Object.values(emptyFlatBucket.portableByProjectHandle ?? {}).some(p => p.portableKey === expectedKey),
    'flat overlay on empty live snapshot must still populate canonical portableByProjectHandle',
  );

  // createImportedUsageOverlay reads projectGrouping from AnalyticsStateStore for empty live snapshots
  const flatOverlayFn = createImportedUsageOverlay(
    { loadImported: async () => ({ entries: [historicalEntry], bucketFallbacks: [] }) },
    { resolveMyAccountKeys: async () => accountKeys },
    state,
  );
  const overlaidViaFactory = await flatOverlayFn(emptyLiveCodex);
  assert.deepEqual(
    Object.values(overlaidViaFactory.buckets['2026-12-09T09'].byProjectHandle).map(p => p.label),
    ['All projects'],
  );
});

test('Wave 7 C2: Codex overlay preserves inputTokens semantics, Insights/Milestones stay <=100%, and Claude includes cacheWriteUnknownTokens', () => {
  const myAccounts = new Set(['codex:111111111111111111111111']);
  const emptyCodex = {
    provider: 'codex',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets: {},
    sessionRows: [],
  };

  // High-cache Codex imported entry (90% cache hit: 1000 fresh + 9000 cacheRead + 500 output = 10500 total).
  const highCacheImported = {
    entries: [{
      entryDigest: 'a'.repeat(24),
      ownerAccountKey: 'codex:111111111111111111111111',
      originId: '0123456789abcdef',
      provider: 'codex',
      utcBucket: '2026-12-10T10',
      model: 'gpt-5.4',
      projectKey: 'folder:demo',
      projectLabel: 'demo',
      turns: 2,
      sessions: 1,
      inputTokens: 1_000,
      outputTokens: 500,
      cacheReadTokens: 9_000,
      pricedTokens: 10_500,
      totalTokens: 10_500,
      costUsd: 0.05,
    }],
    bucketFallbacks: [],
  };

  const overlaid = overlayImportedUsage(emptyCodex, highCacheImported, myAccounts);
  const bucket = overlaid.buckets['2026-12-10T10'];
  assert.equal(bucket.inputTokens, 10_000, 'Codex overlaid bucket.inputTokens must include cacheReadTokens');
  assert.equal(bucket.cacheReadTokens, 9_000);
  assert.deepEqual(bucketInputStats(bucket), {
    freshInput: 1_000,
    cacheRead: 9_000,
    cacheWrite: 0,
    totalInput: 10_000,
    cacheHitRatio: 90,
  });

  const now = Date.parse('2026-12-10T12:00:00.000Z');
  const insights = buildProviderInsights(overlaid, { period: '30d', timeZone: 'UTC', now });
  const cacheRule = insights.rules.find(rule => rule.id === 'codex:cache-context');
  assert.ok(cacheRule);
  assert.equal(cacheRule.evidence.cacheHitRatio, '90%');

  const milestones = evaluateMilestones(overlaid, 'UTC', now);
  const cacheMaster = milestones.find(badge => badge.id === 'codex:cache-master-85');
  assert.ok(cacheMaster);
  assert.equal(cacheMaster.currentValue, 90);
  assert.equal(cacheMaster.earned, true);

  // Round-trip overlaid Codex bucket (without pricingTokens) through PortableUsageExtractor -> inputTokens must stay freshInput (1000).
  const reExtracted = new PortableUsageExtractor().extract([overlaid], '0123456789abcdef', myAccounts);
  assert.equal(reExtracted.length, 1);
  assert.equal(reExtracted[0].inputTokens, 1_000);
  assert.equal(reExtracted[0].cacheReadTokens, 9_000);

  // Low-cache Codex imported entry (40% cache hit) must NOT falsely earn 85%+ Cache Master.
  const lowCacheOverlaid = overlayImportedUsage(emptyCodex, {
    entries: [{
      ...highCacheImported.entries[0],
      entryDigest: 'b'.repeat(24),
      inputTokens: 6_000,
      cacheReadTokens: 4_000,
    }],
    bucketFallbacks: [],
  }, myAccounts);
  const lowMilestones = evaluateMilestones(lowCacheOverlaid, 'UTC', now);
  const lowCacheMaster = lowMilestones.find(badge => badge.id === 'codex:cache-master-85');
  assert.equal(lowCacheMaster.currentValue, 40);
  assert.equal(lowCacheMaster.earned, false);

  // Claude milestones must include cacheWriteUnknownTokens in totalInput denominator.
  const claudeSnap = {
    provider: 'claude',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets: {
      '2026-12-10T10': {
        turns: 1,
        sessions: 1,
        inputTokens: 1_000,
        outputTokens: 500,
        cacheReadTokens: 8_500,
        cacheWriteUnknownTokens: 2_000,
        pricedTokens: 12_000,
        totalTokens: 12_000,
        costUsd: 0.1,
        byModel: { 'claude-sonnet-4-6': { tokens: 12_000, turns: 1, costUsd: 0.1 } },
      },
    },
    sessionRows: [],
  };
  const claudeBadges = evaluateMilestones(claudeSnap, 'UTC', now);
  const claudeCache = claudeBadges.find(badge => badge.id === 'claude:cache-master-85');
  assert.equal(claudeCache.currentValue, 73.9);
  assert.equal(claudeCache.earned, false);
});

test('Wave 7 C4: overlayImportedUsage avoids double-counting Tier-1 entries with Tier-2 bucketFallbacks', () => {
  const myAccounts = new Set(['claude:222222222222222222222222']);
  const liveSnap = {
    provider: 'claude',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets: {
      '2026-12-10T10': {
        turns: 1,
        sessions: 1,
        inputTokens: 100,
        outputTokens: 100,
        cacheReadTokens: 0,
        pricedTokens: 200,
        totalTokens: 200,
        costUsd: 0.01,
        byModel: { 'claude-sonnet-4-6': { tokens: 200, turns: 1, costUsd: 0.01 } },
        byProjectHandle: { ['a'.repeat(64)]: { label: 'demo', tokens: 200, turns: 1, costUsd: 0.01, pricedTokens: 200 } },
      },
    },
    sessionRows: [{
      sessionKey: 's1',
      portableSessionDigest: '1'.repeat(24),
      role: 'unknown',
      startedAt: '2026-12-10T10:00:00.000Z',
      lastActiveAt: '2026-12-10T10:05:00.000Z',
      usage: {
        turns: 1,
        sessions: 1,
        inputTokens: 100,
        outputTokens: 100,
        cacheReadTokens: 0,
        pricedTokens: 200,
        totalTokens: 200,
        costUsd: 0.01,
        byModel: { 'claude-sonnet-4-6': { tokens: 200, turns: 1, costUsd: 0.01 } },
        byProjectHandle: { ['a'.repeat(64)]: { label: 'demo', tokens: 200, turns: 1, costUsd: 0.01, pricedTokens: 200 } },
      },
    }],
  };

  const tier1Entry = {
    entryDigest: '2'.repeat(24),
    ownerAccountKey: 'claude:222222222222222222222222',
    originId: 'aaaaaaaaaaaaaaaa',
    provider: 'claude',
    utcBucket: '2026-12-10T10',
    model: 'claude-sonnet-4-6',
    projectKey: 'folder:demo',
    projectLabel: 'demo',
    turns: 1,
    sessions: 1,
    inputTokens: 150,
    outputTokens: 150,
    cacheReadTokens: 0,
    pricedTokens: 300,
    totalTokens: 300,
    costUsd: 0.02,
  };

  const fallbackExact = {
    ownerAccountKey: 'claude:222222222222222222222222',
    originId: 'bbbbbbbbbbbbbbbb',
    provider: 'claude',
    utcBucket: '2026-12-10T10',
    model: 'claude-sonnet-4-6',
    projectKey: 'folder:demo',
    projectLabel: 'demo',
    turns: 2,
    sessions: 2,
    inputTokens: 250,
    outputTokens: 250,
    cacheReadTokens: 0,
    pricedTokens: 500,
    totalTokens: 500,
    costUsd: 0.03,
  };

  // Fallback equal to live (200) + Tier-1 (300) = 500 must add 0 extra tokens.
  const exactOverlaid = overlayImportedUsage(liveSnap, { entries: [tier1Entry], bucketFallbacks: [fallbackExact] }, myAccounts);
  assert.equal(exactOverlaid.buckets['2026-12-10T10'].totalTokens, 500);
  assert.equal(exactOverlaid.buckets['2026-12-10T10'].turns, 2);

  // Two overlapping owned fallbacks (500 and 650) for the same cell must converge to max(650), not sum deltas.
  const fallbackHigher = {
    ...fallbackExact,
    originId: '7777777777777777',
    inputTokens: 325,
    outputTokens: 325,
    pricedTokens: 650,
    totalTokens: 650,
    turns: 3,
    costUsd: 0.04,
  };
  const multiFallback = overlayImportedUsage(
    liveSnap,
    { entries: [tier1Entry], bucketFallbacks: [fallbackExact, fallbackHigher] },
    myAccounts,
  );
  assert.equal(multiFallback.buckets['2026-12-10T10'].totalTokens, 650);
  assert.equal(multiFallback.buckets['2026-12-10T10'].turns, 3);
});

test('Wave 7 C5: pooled AnalyticsWorkerClient resolves git-root portableKey for local-only repos without origin remote', async t => {
  const root = await tempDirectory(t, 'agentdeck-wave7-c5-');
  const localRepo = join(root, 'local-only-repo');
  const rootCommit = await initGitRepo(localRepo);
  const expectedKey = `git-root:${rootCommit}`;

  const mainResolved = await new GitProjectResolver().resolve(localRepo);
  assert.equal(mainResolved.projectKey, expectedKey);

  const claudeHome = join(root, 'claude-home');
  const projectDir = join(claudeHome, 'projects', 'local-only');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, 'session.jsonl'), JSON.stringify({
    type: 'assistant',
    sessionId: 'local-sess',
    cwd: localRepo,
    timestamp: '2026-12-10T10:00:00.000Z',
    requestId: 'req-local',
    message: {
      id: 'msg-local',
      model: 'claude-sonnet-4-6',
      usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 25 },
    },
  }) + '\n');

  const analyticsDir = join(root, 'analytics');
  const state = new AnalyticsStateStore(analyticsDir);
  const store = new AnalyticsIndexStore(analyticsDir);
  const worker = new AnalyticsWorkerClient();
  t.after(() => worker.dispose());

  const claude = new ClaudeAnalyticsCollector({ homes: () => [claudeHome], state, store, worker });
  const snap = await claude.refresh({ signal: new AbortController().signal, reportProgress() {} });
  const projects = Object.values(snap.buckets['2026-12-10T10'].byProjectHandle ?? {});
  assert.equal(projects.length, 1);
  assert.equal(projects[0].portableKey, expectedKey);
});

test('Wave 7 C6: MilestoneEvaluator and AnalyticsArchiveStore enforce whole-file limits, safe quarantine, and idempotent ledger sync', async t => {
  const root = await tempDirectory(t, 'agentdeck-wave7-c6-');
  const analyticsDir = join(root, 'analytics');
  await mkdir(analyticsDir, { recursive: true });

  // 1. MilestoneEvaluator: oversized milestones.json rejects without quarantining or deleting the file.
  const milestonesFile = join(analyticsDir, 'milestones.json');
  const oversizedMilestones = JSON.stringify({ schemaVersion: 1, awards: [], padding: 'x'.repeat(40 * 1024) });
  await writeFile(milestonesFile, oversizedMilestones);
  const evaluator = new MilestoneEvaluator(analyticsDir, () => Date.UTC(2026, 11, 10, 12));
  await assert.rejects(() => evaluator.loadAwards(), /exceeds the supported size/i);
  assert.equal(await readFile(milestonesFile, 'utf8'), oversizedMilestones);
  assert.equal((await readdir(analyticsDir)).filter(name => name.includes('.corrupt-')).length, 0);

  // Genuine JSON corruption is quarantined safely under lock.
  await writeFile(milestonesFile, '{bad json');
  assert.deepEqual(await evaluator.loadAwards(), []);
  assert.equal((await readdir(analyticsDir)).filter(name => name.startsWith('milestones.json.corrupt-')).length, 1);

  // 2. AnalyticsArchiveStore.setLedgerEnabled: oversized ledgers.json throws without wiping opt-ins.
  const repoA = join(root, 'repo-a');
  const repoB = join(root, 'repo-b');
  await initGitRepo(repoA, 'https://github.com/example/repo-a.git');
  await initGitRepo(repoB, 'https://github.com/example/repo-b.git');
  let now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const archive = new AnalyticsArchiveStore(analyticsDir, () => now);
  const ledgersFile = join(analyticsDir, 'ledgers.json');
  const oversizedLedgers = JSON.stringify({ schemaVersion: 1, enabledProjectKeys: ['git:abc'], padding: 'y'.repeat(70 * 1024) });
  await writeFile(ledgersFile, oversizedLedgers);
  await assert.rejects(() => archive.setLedgerEnabled(repoB, true), /exceeds the supported size/i);
  assert.equal(await readFile(ledgersFile, 'utf8'), oversizedLedgers);

  // Reset to clean state and verify corrupt ledgers.json quarantines cleanly under lock.
  await writeFile(ledgersFile, 'not-json');
  await archive.setLedgerEnabled(repoA, true);
  assert.equal(await archive.isLedgerEnabled(repoA), true);
  assert.equal((await readdir(analyticsDir)).filter(name => name.startsWith('ledgers.json.corrupt-')).length, 1);

  // AnalyticsMaintenance tracks both milestones.json.corrupt-* and ledgers.json.corrupt-* under quarantine and clears them.
  const maintenance = new AnalyticsMaintenance(analyticsDir);
  const inventoryBefore = await maintenance.inventory();
  const quarantineEntry = inventoryBefore.find(entry => entry.category === 'quarantine');
  assert.ok(quarantineEntry);
  assert.equal(quarantineEntry.count, 2, 'inventory must track both milestones and ledgers quarantine files');
  assert.equal(await maintenance.clear({ category: 'quarantine' }), 2);
  assert.equal((await readdir(analyticsDir)).filter(name => name.includes('.corrupt-')).length, 0);
  assert.equal(await archive.isLedgerEnabled(repoA), true, 'clearing quarantine must not disturb ledgers.json');

  // 3. readBundleFile enforces whole-file size cap instead of truncating mid-JSON.
  const hugeBundlePath = join(root, 'huge-bundle.json');
  await writeFile(hugeBundlePath, Buffer.alloc(16 * 1024 * 1024 + 64, 0x20));
  await assert.rejects(() => archive.readBundleFile(hugeBundlePath), /exceeds the supported size/i);

  // 4. syncProjectLedger skips rewriting .agentdeck/usage.json when entries and project are unchanged.
  const projectA = await new GitProjectResolver().resolve(repoA);
  const myAccounts = new Set(['codex:333333333333333333333333']);
  const entry = {
    entryDigest: 'c'.repeat(24),
    ownerAccountKey: 'codex:333333333333333333333333',
    originId: await archive.originId(),
    provider: 'codex',
    utcBucket: '2026-12-10T10',
    model: 'gpt-5.4',
    projectKey: projectA.projectKey,
    projectLabel: projectA.label,
    turns: 1,
    sessions: 1,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    pricedTokens: 150,
    totalTokens: 150,
    costUsd: 0.01,
  };
  const firstSync = await archive.syncProjectLedger(repoA, [entry], myAccounts);
  assert.equal(firstSync.status, 'synced');
  assert.ok(firstSync.writtenBytes > 0);
  const firstContent = await readFile(firstSync.ledgerPath, 'utf8');
  const firstStat = await stat(firstSync.ledgerPath);

  now += 60_000;
  const secondSync = await archive.syncProjectLedger(repoA, [entry], myAccounts);
  assert.equal(secondSync.status, 'synced');
  assert.equal(secondSync.writtenBytes, 0);
  const secondContent = await readFile(firstSync.ledgerPath, 'utf8');
  const secondStat = await stat(firstSync.ledgerPath);
  assert.equal(secondContent, firstContent, 'no-op ledger sync must not churn exportedAt');
  assert.equal(secondStat.mtimeMs, firstStat.mtimeMs);
});

test('Wave 7 C9.1: readBoundedTextSync enforces size/file checks and workspaceLabel resolves linked worktrees', async t => {
  const root = await tempDirectory(t, 'agentdeck-wave7-c91-');
  const small = join(root, 'small.txt');
  const big = join(root, 'big.txt');
  await writeFile(small, 'gitdir: ../main/.git/worktrees/wt1\n');
  await writeFile(big, 'x'.repeat(200));

  assert.equal(readBoundedTextSync(small, 128), 'gitdir: ../main/.git/worktrees/wt1\n');
  assert.equal(readBoundedTextSync(big, 128), undefined);
  assert.equal(readBoundedTextSync(root, 128), undefined);

  // Symlink target must be rejected when symlink creation is supported.
  const linkPath = join(root, 'link.txt');
  let symlinkCreated = false;
  try {
    await symlink(small, linkPath);
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode / elevation may reject file symlinks.
  }
  if (symlinkCreated) {
    assert.equal(readBoundedTextSync(linkPath, 128), undefined);
  }

  // Linked worktree still resolves to parent repository label.
  const mainRepo = join(root, 'parent-repo');
  const worktreeDir = join(root, 'linked-wt');
  await initGitRepo(mainRepo);
  runGit(mainRepo, ['worktree', 'add', '-b', 'wt-branch', worktreeDir]);
  assert.equal(workspaceLabel(worktreeDir), 'parent-repo');
});

test('Wave 7 C9.2: Copilot handles paid overage negative remaining cleanly across normalization, cache, and history', async t => {
  const now = Date.UTC(2026, 11, 10, 12);
  const overagePayload = {
    quota_reset_date_utc: '2027-01-01T00:00:00Z',
    quota_snapshots: {
      premium_interactions: {
        entitlement: 300,
        quota_remaining: -25,
        percent_remaining: -8.33,
      },
    },
  };

  const normalized = normalizeCopilotQuota(overagePayload, now);
  assert.equal(normalized.status, 'available');
  assert.deepEqual(normalized.premium, { used: 325, limit: 300, unit: 'requests' });
  assert.equal(normalized.windows[0].usedPercent, 100);

  // String negative remaining without percent_remaining clamps usedPercent to 100.
  const stringOverage = normalizeCopilotQuota({
    quota_snapshots: {
      premium_interactions: {
        entitlement: '100',
        quota_remaining: '-12.5',
      },
    },
  }, now);
  assert.equal(stringOverage.status, 'available');
  assert.deepEqual(stringOverage.premium, { used: 112.5, limit: 100, unit: 'requests' });
  assert.equal(stringOverage.windows[0].usedPercent, 100);

  // End-to-end through CopilotQuotaCollector cache and CopilotPremiumHistory.
  const home = await tempDirectory(t, 'agentdeck-wave7-c92-');
  let requests = 0;
  const collector = new CopilotQuotaCollector({
    home,
    clock: () => now,
    auth: new CopilotAuth([async () => 'fixture-overage-token']),
    request: async () => {
      requests++;
      return Response.json(overagePayload);
    },
  });

  const first = await collector.collect();
  assert.equal(first.status, 'available');
  assert.deepEqual(first.premium, { used: 325, limit: 300, unit: 'requests' });
  assert.equal(first.windows[0].usedPercent, 100);

  // Second read hits SharedQuotaCache (parseCopilotSnapshot must accept used > limit!).
  const cached = await collector.collect();
  assert.equal(requests, 1);
  assert.deepEqual(cached, first);

  // CopilotPremiumHistory must retain the overage observation.
  const series = await new CopilotPremiumHistory(home, () => now).read();
  assert.equal(series.length, 1);
  assert.equal(series[0].length, 1);
  assert.equal(series[0][0].used, 325);
  assert.equal(series[0][0].limit, 300);
  assert.equal(series[0][0].usedPercent, 100);
});
