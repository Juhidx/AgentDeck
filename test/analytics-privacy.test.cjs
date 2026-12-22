const assert = require('node:assert/strict');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { createTempHomes, runCli, tempDirectory, withEnvOverrides } = require('./helpers/fixture.cjs');
const { loadExtensionModule } = require('./helpers/vscode.cjs');
const { HistoryClear } = require('../dist/runtime/analytics/history-clear');
const { QuotaHistory } = require('../dist/runtime/quota-history');
const { quotaNexusHistoryPath } = require('../dist/runtime/quota-nexus-history');
const { copilotHistoryPath } = require('../dist/runtime/quotas/copilot-history');
const { AdviceSamples } = require('../dist/runtime/analytics/advice-samples');
const { AdviceOrchestrator } = require('../dist/runtime/analytics/advice');
const { UsageInsightEngine } = require('../dist/runtime/analytics/insights');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences');
const { AccountOwnershipResolver } = require('../dist/runtime/analytics/project-identity');
const { AnalyticsArchiveStore } = require('../dist/runtime/analytics/portable-archive');
const { codexOwner } = require('../dist/runtime/portable-owner');

test('independent Codex vaults reconcile owned backup history through CLI and Explorer', async t => {
  const first = await createTempHomes(t);
  const second = await createTempHomes(t);
  const cli = join(__dirname, '../dist/runtime/cli.js');
  const run = (env, ...args) => {
    const result = runCli(cli, env, args, { timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const auth = { chatgpt_account_id: 'workspace-1', chatgpt_user_id: 'person-1' };
  const idToken = 'fixture.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': auth })).toString('base64url') + '.fixture';
  const accountIds = [];
  for (const { env } of [first, second]) {
    const directory = join(env.CODEX_HOME, 'sessions', '2026', '12', '01');
    await mkdir(directory, { recursive: true });
    await writeFile(join(env.CODEX_HOME, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: {
      access_token: 'fixture-access-token', account_id: auth.chatgpt_account_id, id_token: idToken,
    } }));
    run(env, 'accounts', 'import', 'codex');
    accountIds.push(run(env, 'accounts', 'list', 'codex').accounts[0].accountId);
    const timestamp = '2026-12-01T12:00:00Z';
    for (const id of env === first.env ? ['shared', 'older'] : ['shared', 'newer']) {
      const records = [
        { type: 'session_meta', timestamp, payload: { id, timestamp, ...auth } },
        { type: 'turn_context', timestamp, payload: { turn_id: id, model: 'gpt-5.3-codex' } },
        { type: 'event_msg', timestamp, payload: { type: 'token_count', turn_id: id,
          info: { last_token_usage: { input_tokens: 80, output_tokens: 20, cached_input_tokens: 0 } } } },
      ];
      await writeFile(join(directory, 'rollout-' + id + '.jsonl'), records.map(row => JSON.stringify(row)).join('\n') + '\n');
    }
  }
  assert.notEqual(accountIds[0], accountIds[1]);
  const out = join(first.root, 'backup.json');
  run(first.env, 'analytics', 'archive', 'export', '--out', out, '--json');
  const text = await readFile(out, 'utf8');
  assert.doesNotMatch(text, /workspace-1|person-1|fixture-access-token/);
  const bundle = JSON.parse(text);
  assert.equal(bundle.entries.length, 2);
  const owner = codexOwner('workspace-1', 'person-1');
  assert.ok(bundle.entries.every(entry => entry.ownerAccountKey === owner));
  bundle.entries.push({ ...bundle.entries[0], ownerAccountKey: codexOwner('workspace-1', 'person-2') },
    { ...bundle.entries[0], ownerAccountKey: 'unattributed' });
  await writeFile(out, JSON.stringify(bundle));
  const args = ['analytics', 'archive', 'import', '--in', out, '--json'];
  const preview = run(second.env, ...args, '--dry-run').preview;
  assert.equal(preview.addedCells, 1);
  assert.equal(preview.skippedDuplicates, 1);
  assert.equal(preview.skippedForeignAccountCells, 1);
  assert.equal(preview.skippedUnattributedCells, 1);
  run(second.env, ...args);
  assert.equal(run(second.env, ...args, '--dry-run').preview.addedCells, 0);
  withEnvOverrides(t, { AGENTDECK_HOME: second.env.AGENTDECK_HOME, CODEX_HOME: second.env.CODEX_HOME,
    CLAUDE_CONFIG_DIR: second.env.CLAUDE_CONFIG_DIR });
  const ownership = new AccountOwnershipResolver();
  assert.ok((await ownership.resolveMyAccountKeys()).has(owner));
  const archive = new AnalyticsArchiveStore();
  const { AnalyticsExportArchiveController } = loadExtensionModule(t, 'analytics-panel-actions', {
    window: { showOpenDialog: async () => [{ fsPath: out }] },
  });
  const messages = [];
  const controller = new AnalyticsExportArchiveController({ isEnabled: () => true, currentSession: () => ({}),
    isVisible: () => true, post: (_, message) => messages.push(message), showExportTab() {},
    collectSnapshotsWithHydration: async () => [],
  }, undefined, undefined, undefined, archive, ownership);
  await controller.importPortableBackup();
  assert.equal(messages[0].type, 'analytics:importPreview');
  assert.equal(messages[0].preview.skippedForeignAccountCells, 1);
  assert.equal(messages[0].preview.skippedUnattributedCells, 1);
  assert.equal((await archive.loadImported()).entries.length, 1);
  assert.notEqual(await archive.originId(), bundle.originId);
});

test('quota history clearing rechecks scope and concurrent observations and isolates files', async t => {
  const home = await tempDirectory(t, 'AgentDeck scoped history ');
  const now = Date.now();
  const history = new QuotaHistory(home);
  const scope = { provider: 'codex', accountId: 'acct_one', accountLabel: 'Work' };
  const clear = new HistoryClear(home, 'editor', { profileFor: () => 'profile' });
  const record = (accountId, usedPercent) => history.record({
    provider: 'codex', status: 'available', observedAt: new Date(now).toISOString(),
    windows: [{ kind: 'primary', durationMinutes: 300, resetsAt: new Date(now + 60000).toISOString(), usedPercent }],
  }, 'profile', accountId);
  await record(scope.accountId, 20);
  await record('acct_two', 40);
  const legacy = quotaNexusHistoryPath('editor', home);
  const copilot = copilotHistoryPath(home);
  const schedule = join(home, 'quotas', 'reset-schedule.json');
  await Promise.all([legacy, copilot, schedule].map(path => writeFile(path, 'preserved')));
  const choices = await clear.choices(scope);
  assert.match(choices[0].label, /Codex.*Work/);
  assert.equal(await choices[0].clear(() => false), false);
  await record(scope.accountId, 21);
  assert.equal(await choices[0].clear(() => true), false);
  assert.equal(await (await clear.choices(scope))[0].clear(() => true), true);
  assert.deepEqual(await history.read('codex', 'profile', scope.accountId), []);
  assert.equal((await history.read('codex', 'profile', 'acct_two')).length, 1);
  for (const path of [legacy, copilot, schedule]) assert.equal(await readFile(path, 'utf8'), 'preserved');
  assert.equal(await choices[1].clear(() => true), true);
  const [premium] = await clear.choices({ provider: 'copilot', accountId: 'all' });
  assert.match(premium.label, /all credential series/);
  assert.equal(await premium.clear(() => true), true);
});

test('advice preview reads samples only on explicit opt-in and cancels send during secret lookup', async t => {
  const { AnalyticsAdviceController } = loadExtensionModule(t, 'analytics-panel-actions');
  const messages = [];
  let reads = 0;
  const samples = new AdviceSamples(undefined, { read: async () => {
    reads++;
    return { rounds: [{ prompt: 'Example user@example.org password=fixture-private-value' }] };
  } });
  const preferences = defaultAnalyticsPreferences();
  preferences.advice.enabled = true;
  preferences.advice.model = 'fixture';
  const session = { preferences, provider: 'claude', accountId: 'all', accounts: { claude: [] }, tab: 'insights', revision: 1 };
  const snapshot = { provider: 'claude', capabilities: { tokens: true }, buckets: {},
    sessionRows: [{ sessionKey: 'a'.repeat(32), portableSessionDigest: 'b'.repeat(24), lastActiveAt: new Date().toISOString(),
      usage: { totalTokens: 0, byModel: {} } }] };
  let release;
  const advice = new AdviceOrchestrator({ get: () => new Promise(resolve => { release = resolve; }) },
    async () => assert.fail('Unexpected network request'));
  const controller = new AnalyticsAdviceController({
    isVisible: () => true, snapshot: () => snapshot, post: (_, message) => messages.push(message),
  }, {}, advice, {}, new UsageInsightEngine(), samples);
  await controller.prepare(session, 'claude', 'advice', false);
  assert.equal(reads, 0);
  assert.equal(messages.at(-1).includesPromptSamples, false);
  await controller.prepare(session, 'claude', 'advice', true);
  const preview = messages.at(-1);
  assert.ok(preview.includesPromptSamples);
  assert.match(preview.bodyJson, /Example \[email\] password=\[redacted\]/);
  assert.doesNotMatch(preview.bodyJson, /fixture-private-value|user@example/);
  const pending = advice.send(preview.sealId, preferences, 1);
  controller.invalidateConsent();
  release('fixture-key');
  assert.equal((await pending).status, 'invalidated');
  const delayed = new AnalyticsAdviceController({
    isVisible: () => true, snapshot: () => snapshot, post: (_, message) => messages.push(message),
  }, {}, advice, {}, new UsageInsightEngine(), { read: () => new Promise(resolve => { release = resolve; }) });
  const before = messages.length;
  const pendingPreview = delayed.prepare(session, 'claude', 'advice', true);
  session.accountId = 'acct_changed';
  release(['stale selection']);
  await pendingPreview;
  assert.equal(messages.length, before);
  await controller.prepare(session, 'claude', 'advice', true);
  assert.match(messages.at(-1).message, /No eligible prompt samples/);
  assert.equal(reads, 1);
  session.accountId = 'all';
  await controller.prepare(session, 'claude', 'advice', true);
  const changedEndpoint = advice.send(messages.at(-1).sealId, preferences, 1);
  preferences.advice.baseUrl = 'https://other.invalid';
  release('fixture-key');
  assert.equal((await changedEndpoint).status, 'invalidated');
  snapshot.sessionRows = [];
  await controller.prepare(session, 'claude', 'advice', true);
  assert.match(messages.at(-1).message, /No eligible prompt samples/);
});
