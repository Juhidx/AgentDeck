const assert = require('node:assert/strict');
const { readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { tempDirectory } = require('./helpers/fixture.cjs');
const { loadExtensionModule } = require('./helpers/vscode.cjs');
const { HistoryClear } = require('../dist/runtime/analytics/history-clear');
const { QuotaHistory } = require('../dist/runtime/quota-history');
const { quotaNexusHistoryPath } = require('../dist/runtime/quota-nexus-history');
const { copilotHistoryPath } = require('../dist/runtime/quotas/copilot-history');
const { AdviceSamples } = require('../dist/runtime/analytics/advice-samples');
const { AdviceOrchestrator } = require('../dist/runtime/analytics/advice');
const { UsageInsightEngine } = require('../dist/runtime/analytics/insights');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences');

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
  const session = { preferences, provider: 'claude', tab: 'insights', revision: 1 };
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
  snapshot.sessionRows = [];
  await controller.prepare(session, 'claude', 'advice', true);
  assert.match(messages.at(-1).message, /No eligible prompt samples/);
});
