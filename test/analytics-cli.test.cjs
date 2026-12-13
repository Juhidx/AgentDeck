const assert = require('node:assert/strict');
const { mkdir, readFile, readdir, stat, writeFile } = require('node:fs/promises');
const { dirname, join, resolve } = require('node:path');
const { test } = require('node:test');
const { AnalyticsIndexStore, AnalyticsStateStore, AnalyticsWorkerClient, CodexAnalyticsCollector,
  IncrementalLogAnalyticsCollector } = require('../dist/runtime/analytics');
const { storeSessionEvent } = require('../dist/runtime/session-store');
const { createTempHomes, runCli } = require('./helpers/fixture.cjs');

const cli = resolve(__dirname, '../dist/runtime/cli.js');
const dayMs = 86_400_000;

function analytics(env, ...args) {
  const result = runCli(cli, env, ['analytics', ...args]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return args.includes('--json') ? JSON.parse(result.stdout) : result.stdout;
}

async function seedLogs(root, env) {
  const recent = Date.parse(`${new Date(Date.now() - dayMs).toISOString().slice(0, 10)}T23:10:00Z`);
  const older = recent - 35 * dayMs;
  const date = new Date(recent).toISOString().slice(0, 10);
  const codexLog = join(env.CODEX_HOME, 'sessions', ...date.split('-'), `rollout-${date}T23-00-00-fixture-codex.jsonl`);
  await mkdir(dirname(codexLog), { recursive: true });
  const model = JSON.stringify({ type: 'turn_context', timestamp: new Date(older).toISOString(),
    payload: { model: 'gpt-5.3-codex', turn_id: 'private-turn' } });
  await writeFile(codexLog, [model, codexUsage(older, 10, 10), codexUsage(recent, 7, 17)].join('\n') + '\n');

  const project = join(root, 'private-workspace-parent', 'ExampleProject');
  const claudeLog = join(env.CLAUDE_CONFIG_DIR, 'projects', 'example', 'private-claude-session.jsonl');
  await Promise.all([mkdir(project, { recursive: true }), mkdir(dirname(claudeLog), { recursive: true })]);
  await writeFile(claudeLog, JSON.stringify({
    type: 'assistant', timestamp: new Date(recent).toISOString(), requestId: 'private-request',
    sessionId: 'private-claude-session', cwd: project,
    message: { id: 'private-message', model: 'claude-sonnet-4-5', usage: { input_tokens: 20, output_tokens: 5 },
      content: [{ type: 'text', text: 'private-transcript-text' }] },
  }) + '\n');
  return { codexLog, claudeLog, recent };
}

function codexUsage(time, input, total) {
  return JSON.stringify({ type: 'event_msg', timestamp: new Date(time).toISOString(), payload: {
    type: 'token_count', turn_id: 'private-turn', info: {
      last_token_usage: { input_tokens: input, output_tokens: 2, cached_input_tokens: 4 },
      total_token_usage: { input_tokens: total, output_tokens: 2 },
    },
  } });
}

test('standalone analytics reports scoped usage, separate provider totals and a private JSON export', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck analytics CLI ');
  const fixture = await seedLogs(root, env);
  await storeSessionEvent({
    kind: 'agent.active', provider: 'cursor', sessionId: 'private-hook-session', turnId: 'private-hook-turn',
    sourceEvent: 'beforeSubmitPrompt', occurredAt: new Date(fixture.recent).toISOString(),
  }, env.AGENTDECK_HOME);
  assert.match(analytics(env, '--help'), /pricing \[status\|refresh\]/);
  for (const command of ['summary', 'pricing', 'config']) {
    assert.equal(runCli(cli, env, ['analytics', command, '']).status, 2);
  }
  const summary = analytics(env, 'summary', '--provider', 'codex', '--period', '7d', '--tz', 'Asia/Tokyo', '--currency', 'EUR', '--json');
  assert.equal(summary.period, '7d');
  assert.equal(summary.timeZone, 'Asia/Tokyo');
  assert.equal(summary.providers[0].usage.totalTokens, 9);
  assert.equal(summary.providers[0].pricingCoverage, 1);
  assert.match(summary.providers[0].displayCost, /^≈/u);
  assert.equal(summary.providers[0].weeklyValue, undefined);
  const day = analytics(env, 'daily', '--provider', 'codex', '--tz', 'Asia/Tokyo', '--period', '7d', '--json').providers[0].days;
  assert.equal(day.length, 7);
  assert.equal(day.find(row => row.usage.totalTokens > 0).day, new Date(fixture.recent + 9 * 3_600_000).toISOString().slice(0, 10));
  const months = analytics(env, 'monthly', '--provider', 'codex', '--tz', 'UTC', '--json').providers[0].months;
  assert.equal(months.reduce((sum, month) => sum + month.usage.totalTokens, 0), 21);
  const sessions = analytics(env, 'sessions', '--provider', 'claude', '--json').providers[0];
  assert.equal(sessions.sessionUsageScope, 'whole-session');
  assert.match(sessions.sessions[0].sessionKey, /^[a-f0-9]{32}$/u);
  const projects = analytics(env, 'projects', '--provider', 'claude', '--json').providers[0].projects;
  assert.equal(projects[0].label, 'ExampleProject');
  assert.equal(projects[0].tokens, 25);
  assert.match(analytics(env, 'projects', '--provider', 'claude'), /API-equivalent estimate.*Coverage/u);

  const compare = analytics(env, 'compare', '--json');
  assert.deepEqual(Object.keys(compare), ['period', 'timeZone', 'currency', 'providers']);
  const byProvider = new Map(compare.providers.map(row => [row.provider, row]));
  assert.equal(byProvider.size, 6);
  assert.equal(byProvider.get('codex').usage.totalTokens, 21);
  assert.equal(byProvider.get('claude').usage.totalTokens, 25);
  assert.equal(byProvider.get('codex').weeklyValue.periods[0].allowance.status, 'usage-only');
  assert.deepEqual(byProvider.get('cursor').activity, { sessions: 1, turns: 1 });
  assert.deepEqual(byProvider.get('copilot').activity, { sessions: 0 });
  assert.equal(byProvider.get('kimi').usage, undefined);
  const insights = analytics(env, 'insights', '--json');
  assert.equal(insights.providers.length, 6);
  assert.ok(insights.providers.find(row => row.provider === 'codex').insights);
  assert.ok(insights.providers.find(row => row.provider === 'claude').insights);

  const out = join(root, 'usage report.json');
  assert.equal(analytics(env, 'export', '--provider', 'claude', '--out', out, '--json').status, 'written');
  const exported = await readFile(out, 'utf8');
  assert.equal(JSON.parse(exported).providers[0].usage.totalTokens, 25);
  assert.deepEqual(JSON.parse(analytics(env, 'export', '--provider', 'claude')), JSON.parse(exported));
  assert.doesNotMatch(exported, /private-request|private-message|private-claude-session|private-transcript-text|private-workspace-parent/u);
  const svgPreview = analytics(env, 'export', '--kind', 'activity-heatmap', '--format', 'svg', '--json');
  assert.equal(svgPreview.status, 'ok');
  assert.match(svgPreview.content, /^<svg\b/u);
  const svgOut = join(root, 'heatmap.svg');
  assert.equal(analytics(env, 'export', '--kind', 'amount-heatmap', '--format', 'svg', '--out', svgOut, '--json').status, 'written');
  assert.match(await readFile(svgOut, 'utf8'), /^<svg\b/u);
  const duplicate = runCli(cli, env, ['analytics', 'export', '--provider', 'claude', '--out', out]);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /destination already exists/u);
  assert.equal(await readFile(out, 'utf8'), exported);
});

test('analytics maintenance previews clears, retains other providers, and downloads pricing only by request', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck analytics maintenance CLI ');
  const fixture = await seedLogs(root, env);
  const preload = join(root, 'pricing guard.cjs');
  const calls = join(root, 'network calls.txt');
  await writeFile(preload, `
globalThis.fetch = async url => {
  require('node:fs').appendFileSync(${JSON.stringify(calls)}, String(url) + '\\n');
  return new Response(JSON.stringify({
    'fixture-model': { mode: 'chat', input_cost_per_token: 0.000004, output_cost_per_token: 0.000008 },
  }));
};
`);
  env.NODE_OPTIONS = `--require "${preload.replaceAll('\\', '/')}"`;
  const directory = join(env.AGENTDECK_HOME, 'analytics');
  const config = analytics(env, 'config', 'set', '--tz', 'UTC', '--currency', 'EUR', '--custom-pricing',
    '{"gpt-5.3-codex":{"input":10,"output":20}}', '--json');
  assert.equal(config.timeZone, 'UTC');
  assert.equal(analytics(env, 'config', '--json').displayCurrency, 'EUR');
  const invalid = runCli(cli, env, ['analytics', 'config', 'set', '--tz', 'Not/A_Timezone']);
  assert.equal(invalid.status, 2);
  assert.equal(analytics(env, 'config', '--json').timeZone, 'UTC');
  const invalidClear = runCli(cli, env, ['analytics', 'clear', '--scope', 'preferences', '--provider', 'codex', '--yes']);
  assert.equal(invalidClear.status, 2);

  assert.equal(analytics(env, 'pricing', 'status', '--json').liteLlm, null);
  assert.ok(analytics(env, 'rebuild', '--provider', 'codex', '--json').providers[0].updatedAt);
  analytics(env, 'summary', '--provider', 'claude', '--json');
  await assert.rejects(stat(calls), { code: 'ENOENT' });
  const count = analytics(env, 'inventory', '--provider', 'codex', '--json').entries[0].count;
  assert.equal(count, 1);
  const before = await readdir(directory);
  const preview = analytics(env, 'clear', '--provider', 'codex', '--json');
  assert.equal(preview.dryRun, true);
  assert.equal(preview.targets[0].provider, 'codex');
  assert.deepEqual(await readdir(directory), before);
  const source = await readFile(fixture.codexLog, 'utf8');
  assert.deepEqual(analytics(env, 'clear', '--provider', 'codex', '--yes', '--json'), { dryRun: false, removed: 1 });
  assert.equal(await readFile(fixture.codexLog, 'utf8'), source);
  assert.deepEqual((await readdir(directory)).filter(file => !file.startsWith('codex-')),
    before.filter(file => !file.startsWith('codex-')));
  const downloaded = analytics(env, 'pricing', 'refresh', '--json');
  assert.equal(downloaded.entryCount, 1);
  assert.deepEqual(analytics(env, 'pricing', '--json').liteLlm, downloaded);
  assert.match(await readFile(calls, 'utf8'), /^https:\/\/raw\.githubusercontent\.com\/BerriAI\/litellm\/[^\n]+\n$/u);
  const quarantine = 'preferences.json.corrupt-1234';
  await writeFile(join(directory, quarantine), '{');
  for (const [scope, file] of [['quarantine', quarantine], ['preferences', 'preferences.json'], ['pricing', 'pricing-cache.json']]) {
    const files = await readdir(directory);
    assert.ok(files.includes(file));
    const preview = analytics(env, 'clear', '--scope', scope, '--json');
    assert.equal(preview.dryRun, true);
    assert.equal(preview.targets[0].count, 1);
    assert.deepEqual(await readdir(directory), files);
    assert.deepEqual(analytics(env, 'clear', '--scope', scope, '--yes', '--json'), { dryRun: false, removed: 1 });
    assert.deepEqual(await readdir(directory), files.filter(name => name !== file));
  }
  assert.equal(analytics(env, 'pricing', '--json').liteLlm, null);
  assert.equal(await readFile(fixture.codexLog, 'utf8'), source);
});

test('a budgeted collector rebuild publishes its replacement only after all passes complete', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck budgeted rebuild ');
  await seedLogs(root, env);
  const directory = join(env.AGENTDECK_HOME, 'analytics');
  const store = new AnalyticsIndexStore(directory);
  const state = new AnalyticsStateStore(directory);
  const worker = new AnalyticsWorkerClient();
  const options = { home: env.CODEX_HOME, store, state };
  const refresh = { signal: new AbortController().signal, reportProgress() {} };
  const baseline = await new CodexAnalyticsCollector(options).refresh(refresh);
  const [file] = (await readdir(directory)).filter(file => file.endsWith('.index.json'));
  const path = join(directory, file);
  const before = await readFile(path, 'utf8');
  let phases = 0;
  let interrupted = true;
  const collector = new CodexAnalyticsCollector({
    ...options, worker: {
      async scan(request, ...args) {
        assert.equal(await readFile(path, 'utf8'), before);
        phases++;
        if (interrupted && phases === 2) throw new Error('injected rebuild failure');
        return worker.scan({ ...request, maxBytes: 500 }, ...args);
      },
    },
  });
  await assert.rejects(collector.refresh({ ...refresh, rebuild: true }), /injected rebuild failure/u);
  assert.equal(await readFile(path, 'utf8'), before);
  phases = 0;
  interrupted = false;
  const rebuilt = await collector.refresh({ ...refresh, rebuild: true });
  assert.ok(phases > 1);
  assert.deepEqual(rebuilt.buckets, baseline.buckets);

  const saved = await readFile(path, 'utf8');
  const stalled = JSON.parse(saved);
  let stalledPasses = 0;
  class StalledCollector extends IncrementalLogAnalyticsCollector {
    constructor() { super('codex', store); }
    async roots() { return [{ homeHash: stalled.homeHash, directory: env.CODEX_HOME }]; }
    async scanRoot() {
      assert.ok(++stalledPasses <= 2, 'a stalled rebuild attempted another pass');
      return { checkpoint: structuredClone(stalled), budgetExhausted: true };
    }
    project() { assert.fail('a stalled rebuild reached projection'); }
  }
  await assert.rejects(new StalledCollector().refresh({ ...refresh, rebuild: true }), /analytics rebuild could not advance/u);
  assert.equal(await readFile(path, 'utf8'), saved);
});
