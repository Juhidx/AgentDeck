const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { parsePortableBundle } = require('../dist/shared/analytics-portable.js');
const { AccountOwnershipResolver, GitProjectResolver } = require('../dist/runtime/analytics/project-identity.js');
const { AnalyticsReconciliationMatrix } = require('../dist/runtime/analytics/reconciliation-matrix.js');
const { AnalyticsArchiveStore } = require('../dist/runtime/analytics/portable-archive.js');
const { BackupSelection } = require('../dist/runtime/analytics/backup-selection.js');
const { CrossProviderProjectAggregator } = require('../dist/runtime/analytics/project-aggregator.js');
const { AnalyticsMaintenance } = require('../dist/runtime/analytics/maintenance.js');
const { tempDirectory } = require('./helpers/fixture.cjs');
const { loadExtensionModule } = require('./helpers/vscode.cjs');

function makeEntry(overrides = {}) {
  return {
    entryDigest: AccountOwnershipResolver.entryDigest('claude', 'session-1'),
    ownerAccountKey: AccountOwnershipResolver.ownerAccountKey('claude', 'dev-a-uuid'),
    originId: '1111111111111111',
    provider: 'claude',
    utcBucket: '2026-03-20T10',
    model: 'claude-sonnet-4-6',
    projectKey: GitProjectResolver.projectKeyFromRemote('https://github.com/Juhidx/AgentDeck.git'),
    projectLabel: 'AgentDeck',
    turns: 5,
    sessions: 1,
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 2000,
    pricedTokens: 3500,
    totalTokens: 3500,
    costUsd: 1.25,
    ...overrides,
  };
}

test('Explorer exports only the chosen project and currently owned imported entries and fallback cells', async t => {
  const root = await tempDirectory(t, 'AgentDeck backup selection ');
  const archive = new AnalyticsArchiveStore(join(root, 'analytics'));
  const selected = makeEntry();
  const other = makeEntry({ projectKey: 'folder:Other', projectLabel: 'Other', entryDigest: 'a'.repeat(24) });
  const foreign = makeEntry({ ownerAccountKey: AccountOwnershipResolver.ownerAccountKey('claude', 'foreign'),
    entryDigest: 'b'.repeat(24) });
  const entries = [selected, other, foreign];
  const bucketFallbacks = entries.map(entry => {
    const cell = { ...entry, utcBucket: '2026-03-19T10' };
    delete cell.entryDigest;
    return cell;
  });
  t.mock.method(archive, 'loadImported', async () => ({ entries, bucketFallbacks }));
  const warnings = [];
  const owners = new Set([selected.ownerAccountKey]);
  const unresolved = { ...selected, ownerAccountKey: 'unattributed' };
  const scoped = new BackupSelection([selected, unresolved, foreign], { entries: [], bucketFallbacks: [] }, owners, 'project');
  assert.deepEqual(scoped.entries, [selected]);
  let destination;
  let revoke = false;
  const { AnalyticsExportArchiveController } = loadExtensionModule(t, 'analytics-panel-actions', {
    Uri: { file: fsPath => ({ fsPath }) },
    window: {
      showSaveDialog: async () => {
        if (revoke) owners.clear();
        return { fsPath: destination };
      },
      showWarningMessage: message => warnings.push(message),
      showInformationMessage() {},
    },
  });
  const controller = new AnalyticsExportArchiveController({
    isEnabled: () => true, currentSession: () => undefined, collectSnapshotsWithHydration: async () => [],
  }, undefined, undefined, undefined, archive, { resolveMyAccountKeys: async () => new Set(owners) });

  destination = join(root, 'project.json');
  await controller.exportPortableBackup('project', selected.projectKey);
  const project = await archive.readBundleFile(destination);
  assert.equal(project.scope, 'project');
  assert.deepEqual(project.entries, [selected]);
  assert.deepEqual(project.bucketFallbacks, [bucketFallbacks[0]]);
  destination = join(root, 'overall.json');
  await controller.exportPortableBackup('overall');
  const overall = await archive.readBundleFile(destination);
  assert.equal(overall.scope, 'overall');
  assert.deepEqual(new Set(overall.entries.map(row => row.projectKey)), new Set([selected.projectKey, other.projectKey]));
  assert.equal(overall.entries.length, 2);
  assert.equal(overall.bucketFallbacks.length, 2);
  assert.ok(overall.bucketFallbacks.every(row => owners.has(row.ownerAccountKey)));
  assert.deepEqual(warnings, []);

  destination = join(root, 'stale.json');
  revoke = true;
  await controller.exportPortableBackup('project', selected.projectKey);
  assert.match(warnings.at(-1), /accounts changed/);
  await assert.rejects(stat(destination), { code: 'ENOENT' });
});

test('H7 Pass 1 & 2: Strict account-ownership isolation and partition-preserving multi-developer repo ledger sync', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agentdeck-h7-team-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const analyticsDir = join(root, 'analytics');
  const repoDir = join(root, 'AgentDeck');
  await mkdir(join(repoDir, '.git'), { recursive: true });
  await writeFile(join(repoDir, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:Juhidx/AgentDeck.git\n', 'utf8');

  const devAKey = AccountOwnershipResolver.ownerAccountKey('claude', 'dev-a-uuid');
  const devBKey = AccountOwnershipResolver.ownerAccountKey('claude', 'dev-b-uuid');
  const project = await new GitProjectResolver().resolve(repoDir);
  assert.equal(project.label, 'AgentDeck');
  assert.match(project.projectKey, /^git:[a-f0-9]{24}$/u);
  // Same canonical key regardless of HTTPS vs SSH vs Windows/macOS path.
  assert.equal(project.projectKey, GitProjectResolver.projectKeyFromRemote('https://user:pass@github.com/juhidx/agentdeck.git'));

  const devAEntry = makeEntry({ ownerAccountKey: devAKey, projectKey: project.projectKey, costUsd: 4.0, totalTokens: 10_000, pricedTokens: 10_000 });
  const devBEntry1 = makeEntry({
    entryDigest: AccountOwnershipResolver.entryDigest('claude', 'dev-b-session-1'),
    ownerAccountKey: devBKey,
    originId: '2222222222222222',
    projectKey: project.projectKey,
    costUsd: 6.5,
    totalTokens: 20_000,
    pricedTokens: 20_000,
  });
  const devBEntry2 = makeEntry({
    entryDigest: AccountOwnershipResolver.entryDigest('codex', 'dev-b-session-2'),
    ownerAccountKey: AccountOwnershipResolver.ownerAccountKey('codex', 'dev-b-codex'),
    originId: '2222222222222222',
    provider: 'codex',
    model: 'gpt-5.3-codex',
    projectKey: project.projectKey,
    costUsd: 3.5,
    totalTokens: 15_000,
    pricedTokens: 15_000,
  });

  const archive = new AnalyticsArchiveStore(analyticsDir);
  const myAccountKeys = new Set([devAKey]);

  // Opt-in guard: disabled repo writes 0 files to .agentdeck/usage.json.
  const disabledResult = await archive.syncProjectLedger(repoDir, [devAEntry], myAccountKeys);
  assert.equal(disabledResult.status, 'disabled');
  await assert.rejects(() => stat(join(repoDir, '.agentdeck', 'usage.json')));

  // Seed existing ledger with Dev B's entries, then enable and sync as Dev A.
  await mkdir(join(repoDir, '.agentdeck'), { recursive: true });
  const ledgerPath = join(repoDir, '.agentdeck', 'usage.json');
  const { entryDigest: _digest, ...fallback } = devBEntry1;
  await archive.exportProject(project, [devBEntry1, devBEntry2], ledgerPath, [fallback]);
  await archive.setLedgerEnabled(repoDir, true);

  const synced = await archive.syncProjectLedger(repoDir, [devAEntry], myAccountKeys);
  assert.equal(synced.status, 'synced');
  assert.equal(synced.ownedEntries, 1);
  assert.equal(synced.preservedForeignEntries, 2);

  // Verify Dev B's entries remain untouched verbatim in .agentdeck/usage.json.
  const ledger = await archive.readProjectLedger(repoDir);
  assert.equal(ledger.entries.length, 3);
  assert.deepEqual(ledger.bucketFallbacks, [fallback]);
  assert.deepEqual(ledger.entries.find(e => e.entryDigest === devBEntry1.entryDigest), devBEntry1);
  assert.deepEqual(ledger.entries.find(e => e.entryDigest === devBEntry2.entryDigest), devBEntry2);

  // Importing the shared ledger as Dev A strictly skips Dev B's foreign entries.
  const preview = await archive.previewImport(ledger, myAccountKeys, []);
  assert.equal(preview.addedCells, 1);
  assert.equal(preview.skippedForeignAccountCells, 3);
  await assert.rejects(archive.commitImport(preview.importSealId, 'keep-higher', async () => new Set()), /ownership changed/);
  await assert.rejects(archive.commitImport(preview.importSealId), /expired/);
  assert.deepEqual((await archive.loadImported()).entries, []);

  // CrossProviderProjectAggregator keeps myUsage strictly Dev A-only while wholeProjectCost aggregates all accounts.
  const aggregator = new CrossProviderProjectAggregator();
  const [projSnap] = aggregator.aggregate({
    myEntries: [devAEntry],
    myAccountKeys,
    projectLedgers: [{ bundle: ledger, ledgerEnabled: true }],
  });
  assert.equal(projSnap.myUsage.combined.processedTokens, 10_000);
  assert.equal(projSnap.myUsage.byProvider.claude.costUsd, 4.0);
  assert.equal(projSnap.myUsage.byProvider.codex, undefined);
  assert.equal(projSnap.wholeProjectCost.accountCount, 3);
  assert.equal(projSnap.wholeProjectCost.combinedEstimatedCostUsd, 14.0);
  assert.equal(projSnap.wholeProjectCost.byProviderCostUsd.claude.costUsd, 10.5);
  assert.equal(projSnap.wholeProjectCost.byProviderCostUsd.codex.costUsd, 3.5);
  const wrong = { projectKey: 'folder:Another', label: 'Another' };
  await archive.exportProject(wrong, [], ledgerPath);
  const before = await readFile(ledgerPath);
  await assert.rejects(archive.syncProjectLedger(repoDir, [devAEntry], myAccountKeys), /different project/);
  assert.deepEqual(await readFile(ledgerPath), before);
});

test('H7 Pass 3 & 4: Zero-duplication reinstall reconciliation and multi-computer same-day union with strict idempotence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agentdeck-h7-union-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const archive = new AnalyticsArchiveStore(join(root, 'analytics'));
  const myKey = AccountOwnershipResolver.ownerAccountKey('codex', 'same-user-id');
  const myAccountKeys = new Set([myKey]);
  const projectKey = GitProjectResolver.projectKeyFromRemote('https://github.com/Juhidx/AgentDeck');

  const historical = makeEntry({
    entryDigest: AccountOwnershipResolver.entryDigest('codex', 'old-session-jan'),
    ownerAccountKey: myKey,
    originId: 'aaaaaaaaaaaaaaaa',
    provider: 'codex',
    utcBucket: '2026-01-15T09',
    projectKey,
    totalTokens: 5000,
    pricedTokens: 5000,
    costUsd: 1.5,
  });
  const overlappingLocal = makeEntry({
    entryDigest: AccountOwnershipResolver.entryDigest('codex', 'shared-session-mar'),
    ownerAccountKey: myKey,
    originId: 'bbbbbbbbbbbbbbbb', // new origin.id after reinstall!
    provider: 'codex',
    utcBucket: '2026-03-20T10',
    projectKey,
    turns: 8,
    totalTokens: 8000,
    pricedTokens: 8000,
    costUsd: 2.4,
  });
  const overlappingOlderBackup = { ...overlappingLocal, originId: 'aaaaaaaaaaaaaaaa', turns: 5, totalTokens: 5000, pricedTokens: 5000, costUsd: 1.5 };
  const pc2SameDayDistinct = makeEntry({
    entryDigest: AccountOwnershipResolver.entryDigest('codex', 'pc2-distinct-session-mar'),
    ownerAccountKey: myKey,
    originId: 'cccccccccccccccc',
    provider: 'codex',
    utcBucket: '2026-03-20T10',
    projectKey,
    turns: 4,
    totalTokens: 4000,
    pricedTokens: 4000,
    costUsd: 1.2,
  });

  const backupPath = join(root, 'overall-backup.json');
  await archive.exportOverall([historical, overlappingOlderBackup, pc2SameDayDistinct], backupPath);
  const loadedBundle = await archive.readBundleFile(backupPath);

  // Import against live local logs containing overlappingLocal: 0 duplicate tokens!
  const preview1 = await archive.previewImport(loadedBundle, myAccountKeys, [overlappingLocal]);
  assert.equal(preview1.addedCells, 2); // historical + pc2SameDayDistinct
  assert.equal(preview1.updatedCells, 0);
  assert.equal(preview1.skippedDuplicates, 1); // overlappingOlderBackup <= overlappingLocal

  await archive.commitImport(preview1.importSealId, 'keep-higher');
  const imported = await archive.loadImported();
  // Only non-live imported entries are persisted; overlappingLocal stays in live logs without duplication.
  assert.equal(imported.entries.length, 2);
  assert.equal(imported.entries.some(e => e.entryDigest === overlappingLocal.entryDigest), false);
  const [combined] = new CrossProviderProjectAggregator().aggregate({
    myEntries: [overlappingLocal, ...imported.entries],
    myAccountKeys,
  });
  assert.equal(combined.myUsage.combined.processedTokens, 17_000); // 5000 + 8000 + 4000, never 25000 or 13000!

  // Re-importing the exact same bundle is a strict no-op.
  const preview2 = await archive.previewImport(loadedBundle, myAccountKeys, [overlappingLocal]);
  assert.equal(preview2.addedCells, 0);
  assert.equal(preview2.updatedCells, 0);
  assert.equal(preview2.skippedDuplicates, 3);

  // AnalyticsMaintenance sees imported category and clears it cleanly.
  const maintenance = new AnalyticsMaintenance(join(root, 'analytics'));
  const inv = await maintenance.inventory();
  assert.ok(inv.some(entry => entry.category === 'imported' && entry.count === 1));
  assert.equal(await maintenance.clear({ category: 'imported' }), 1);
});

test('H7 Pass 5 & 6: Tier 2 ambiguous fallback overlap policies, prototype-pollution rejection, and zero-leakage check', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agentdeck-h7-sec-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const myKey = AccountOwnershipResolver.ownerAccountKey('claude', 'user-1');
  const myAccountKeys = new Set([myKey]);
  const baseFallback = {
    ownerAccountKey: myKey,
    originId: 'aaaaaaaaaaaaaaaa',
    provider: 'claude',
    utcBucket: '2026-03-20T10',
    model: 'claude-sonnet-4-6',
    projectKey: 'folder:AgentDeck',
    projectLabel: 'AgentDeck',
    turns: 3,
    sessions: 1,
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 0,
    pricedTokens: 1500,
    totalTokens: 1500,
    costUsd: 0.5,
  };
  const incomingDifferentOrigin = { ...baseFallback, originId: 'bbbbbbbbbbbbbbbb', turns: 5, totalTokens: 2500, pricedTokens: 2500, costUsd: 0.8 };
  const bundle = {
    schemaVersion: 1,
    scope: 'overall',
    exportedAt: '2026-03-20T12:00:00.000Z',
    originId: 'bbbbbbbbbbbbbbbb',
    entries: [],
    bucketFallbacks: [incomingDifferentOrigin],
  };

  const matrix = new AnalyticsReconciliationMatrix();
  const preview = matrix.preview({ bundle, existingEntries: [], existingFallbacks: [baseFallback], myAccountKeys });
  assert.equal(preview.ambiguousOverlaps, 1);

  // Unknown seal is rejected.
  assert.throws(() => matrix.applySealed('0'.repeat(32), 'combine'), /unknown or expired/i);

  // Default keep-higher takes max (2500); explicit combine sums both origins (4000).
  const keepHigher = matrix.reconcile({ bundle, existingEntries: [], existingFallbacks: [baseFallback], myAccountKeys }, 'keep-higher');
  assert.equal(keepHigher.mergedFallbacks[0].totalTokens, 2500);

  const combined = matrix.applySealed(preview.importSealId, 'combine');
  assert.equal(combined.mergedFallbacks[0].totalTokens, 4000);
  assert.equal(combined.mergedFallbacks[0].turns, 8);

  // Prototype pollution and path traversal in projectLabel fail closed.
  const polluted = JSON.parse('{"schemaVersion":1,"scope":"overall","exportedAt":"2026-03-20T12:00:00.000Z","originId":"aaaaaaaaaaaaaaaa","entries":[],"__proto__":{"polluted":true}}');
  assert.equal(parsePortableBundle(polluted), undefined);
  assert.equal(parsePortableBundle({ ...bundle, entries: [makeEntry({ projectLabel: '../escape' })] }), undefined);

  // Exported bundle contains zero raw paths, emails, or secrets.
  const archive = new AnalyticsArchiveStore(join(root, 'analytics'));
  const outPath = join(root, 'clean.json');
  await archive.exportOverall([makeEntry({ ownerAccountKey: myKey })], outPath);
  const rawText = await readFile(outPath, 'utf8');
  assert.doesNotMatch(rawText, /C:\\|\/Users\/|@|sk-ant-/u);
});
