const assert = require('node:assert/strict');
const { appendFile, mkdir, readFile, readdir, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { createTempHomes, runCli } = require('./helpers/fixture.cjs');
const { loadExtensionModule } = require('./helpers/vscode.cjs');
const { AnalyticsTimeline } = require('../dist/shared/analytics-timeline');
const { activityTimeline } = require('../dist/shared/activity-timeline');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences');
const { buildProviderInsights } = require('../dist/shared/analytics-insights');
const { AnalyticsStateStore, AnalyticsIndexStore, AnalyticsWorkerClient, ClaudeAnalyticsCollector, StoredHookActivityCollector } =
  require('../dist/runtime/analytics');
const { ClaudeSessionSource } = require('../dist/runtime/analytics/claude-session-source');
const { SvgArtifactExporter } = require('../dist/runtime/analytics/exporter');
const { emptyUsageBucket } = require('../dist/shared/analytics-buckets');

test('Claude ranks deduplicated prompt turns across appends and reads redacted excerpts only on request', async t => {
  const { env } = await createTempHomes(t);
  const directory = join(env.AGENTDECK_HOME, 'analytics');
  const state = new AnalyticsStateStore(directory);
  const homes = () => [env.CLAUDE_CONFIG_DIR];
  const worker = new AnalyticsWorkerClient();
  let maxBytes;
  const collector = new ClaudeAnalyticsCollector({ homes, store: new AnalyticsIndexStore(directory), state,
    worker: { scan: (request, ...args) => worker.scan({ ...request, maxBytes }, ...args), dispose: () => worker.dispose() } });
  t.after(() => collector.dispose());
  const now = Date.parse('2026-03-10T12:00:00Z');
  const timestamp = new Date(now).toISOString();
  const folder = join(env.CLAUDE_CONFIG_DIR, 'projects', 'sample');
  await mkdir(folder, { recursive: true });
  const user = (sessionId, uuid, content) => JSON.stringify({ type: 'user', sessionId, uuid, timestamp, message: { content } }) + '\n';
  const assistant = (sessionId, id, output, model = 'claude-sonnet-4-6') => JSON.stringify({
    type: 'assistant', timestamp, sessionId, requestId: 'req-' + id,
    message: { id, model, usage: { output_tokens: output } },
  }) + '\n';
  const refresh = () => collector.refresh({ signal: new AbortController().signal, reportProgress() {} });
  const path = join(folder, 'expensive.jsonl');
  await writeFile(path, assistant('expensive', 'no-boundary', 5000) +
    user('expensive', 'prompt-one', 'Fix this password=private-example-value'));
  await writeFile(join(folder, 'cheap.jsonl'), Array.from({ length: 10 }, (_, n) =>
    user('cheap', 'turn-' + n, 'test') + assistant('cheap', 'reply-' + n, 20)).join(''));
  const initial = await refresh();
  assert.equal(initial.claudeTurns, undefined);
  const preferences = await state.updatePreferences({ showCostliestTurns: true });
  maxBytes = Buffer.byteLength(user('cheap', 'turn-0', 'test'));
  assert.deepEqual((await refresh()).buckets, initial.buckets);
  maxBytes = undefined;
  await refresh();
  await appendFile(path, assistant('expensive', 'one', 60) + assistant('expensive', 'one', 60) +
    user('expensive', 'tool', [{ type: 'tool_result', content: 'hidden output' }]) +
    assistant('expensive', 'two', 40) + assistant('expensive', 'unknown', 25, 'unlisted-model') +
    user('expensive', undefined, 'missing identifier') + assistant('expensive', 'unlinked', 2000));
  const snapshot = await refresh();
  const report = buildProviderInsights(snapshot, { preferences, now, timeZone: 'UTC' });
  assert.equal(snapshot.claudeTurns.length, 11);
  const top = report.claudeCostliestTurns[0];
  assert.equal(top.tokens, 125);
  assert.equal(top.pricedTokens, 100);
  assert.equal(top.driver, 'Output');
  assert.equal(top.costUsd, 0.0015);
  assert.equal(snapshot.sessionRows.find(row => row.usage.totalTokens === 200).usage.turns, 10);
  assert.deepEqual((await refresh()).claudeTurns, snapshot.claudeTurns);
  const source = new ClaudeSessionSource(homes, state);
  assert.equal(await source.turnSnippet(top.sessionKey, top.turnKey, new AbortController().signal), 'Fix this password=[redacted]');
  assert.equal(await source.turnSnippet(top.sessionKey, 'd'.repeat(32), new AbortController().signal), undefined);
  const file = (await readdir(directory)).find(name => name.endsWith('.index.json'));
  assert.doesNotMatch(await readFile(join(directory, file), 'utf8'), /prompt-one|Fix this|private-example-value|hidden output/);
});

test('retained hook activity folds duplicate starts and repeated civil hours while keeping lineage private', async () => {
  const event = { provider: 'kimi', kind: 'agent.active', sessionId: 'raw-child', parentSessionId: 'raw-parent',
    sourceEvent: 'TurnStarted', occurredAt: '2026-11-01T05:30:00Z', turnId: 'turn-one', projectLabel: 'Studio' };
  const events = [event, event, { ...event, sourceEvent: 'UserPromptSubmit' },
    { ...event, turnId: 'turn-two', occurredAt: '2026-11-01T06:30:00Z' },
    { ...event, sessionId: 'raw-parent', parentSessionId: undefined, projectLabel: undefined, occurredAt: '2026-10-31T12:00:00Z' }];
  const snapshot = await new StoredHookActivityCollector('kimi', 'fixture', async () => ({ events }))
    .refresh({ signal: new AbortController().signal });
  const calendar = new AnalyticsTimeline({}, { timeZone: 'America/New_York', now: Date.parse('2026-11-01T13:00:00Z') });
  const today = activityTimeline(snapshot.hookSessions, calendar, 'today', 'hour');
  assert.equal(today.groups.length, 1);
  assert.equal(today.groups[0].label, '01:00');
  assert.equal(today.groups[0].turns, 2);
  assert.equal(today.sessions, 1);
  const history = activityTimeline(snapshot.hookSessions, calendar, 'all', 'session');
  assert.equal(history.longestStreak, 2);
  events.push({ ...event, turnId: 'legacy-only', sourceEvent: 'UserPromptSubmit' });
  const mixed = await new StoredHookActivityCollector('kimi', 'fixture', async () => ({ events }))
    .refresh({ signal: new AbortController().signal });
  assert.equal(mixed.activity.turns, 4);
  assert.equal(history.groups[0].parentKey, history.groups[1].label);
  assert.equal(history.groups[1].project, 'Unattributed');
  assert.equal(activityTimeline(snapshot.hookSessions, calendar, 'all', 'month').groups.length, 2);
  assert.doesNotMatch(JSON.stringify(history), /raw-child|raw-parent|costUsd|totalTokens/);
});

test('amount previews reprice the selected days, preserve interactive estimates and show partial coverage', async t => {
  const preferences = defaultAnalyticsPreferences();
  preferences.customModelPricingJson = JSON.stringify({ 'gpt-5.3-codex': { input: 99, output: 100 },
    custom: { input: 7, output: 14 }, ignored: 'ignore', free: { input: 0, output: 0 } });
  const now = Date.parse('2026-05-01T12:00:00Z');
  const bucket = model => ({ ...emptyUsageBucket(), totalTokens: 1000000, costUsd: 99,
    byModel: { [model]: { tokens: 1000000, turns: 1, costUsd: 99, pricingTokens: { freshInput: 1000000, cacheRead: 0, output: 0 } } } });
  const snapshots = [
    { provider: 'codex', capabilities: { costs: true }, buckets: { '2026-05-01T10': bucket('gpt-5.3-codex') } },
    { provider: 'antigravity', capabilities: { costs: true }, buckets: { '2026-05-01T10': bucket('custom') } },
    { provider: 'claude', capabilities: { costs: true }, buckets: {
      '2026-05-01T10': bucket('claude-sonnet-unknown-fixture'), '2026-04-30T10': bucket('custom'),
      '2026-04-29T10': bucket('ignored'), '2026-04-28T10': bucket('free'),
    } },
  ];
  const exporter = new SvgArtifactExporter(() => now);
  const options = { provider: 'compare', kind: 'amount-heatmap', format: 'svg', period: '30d', rangeDays: 30, timeZone: 'UTC' };
  const { AnalyticsExportArchiveController } = loadExtensionModule(t, 'analytics-panel-actions');
  const messages = [];
  const controller = new AnalyticsExportArchiveController({ collectLoadedSnapshots: () => snapshots, isVisible: () => true,
    post: (_, message) => messages.push(message) }, exporter);
  await controller.previewExport({ preferences, revision: 1, pricingRevision: 1 }, options);
  const svg = messages[0].content;
  assert.match(svg, /Codex.*1[.,]75.*100\.0% coverage/);
  assert.match(svg, /Antigravity.*7[.,]00.*100\.0% coverage/);
  assert.match(svg, /Claude Code.*7[.,]00.*50\.0% coverage/);
  assert.match(svg, /2026-05-01: Unpriced/);
  assert.match(svg, /2026-04-29: Unpriced/);
  assert.match(svg, /2026-04-28: .*0[.,]00.*100\.0% coverage/);
  assert.match(svg, /No usage/);
  assert.equal(snapshots[0].buckets['2026-05-01T10'].costUsd, 99);

  const { env } = await createTempHomes(t);
  const folder = join(env.CLAUDE_CONFIG_DIR, 'projects', 'sample');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'turn.jsonl'), JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(),
    message: { id: 'm', model: 'claude-sonnet-unknown-fixture', usage: { output_tokens: 100 } } }) + '\n');
  const result = runCli(join(__dirname, '../dist/runtime/cli.js'), env,
    ['analytics', 'export', '--provider', 'claude', '--kind', 'amount-heatmap', '--format', 'svg']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Claude Code.*Unpriced/);
});
