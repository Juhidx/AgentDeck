const assert = require('node:assert/strict');
const { appendFile, mkdir, readFile, readdir, unlink, writeFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { AnalyticsIndexStore, AnalyticsStateStore, AnalyticsWorkerClient, ClaudeAnalyticsCollector,
  LiteLlmPricingCache, PricingCatalog, PricingOverrides } = require('../dist/runtime/analytics');
const { claudeHomes } = require('../dist/runtime/paths');
const { tempDirectory } = require('./helpers/fixture.cjs');

const now = Date.parse('2026-12-09T08:18:00Z');
const bucketKey = '2026-12-09T08';

function assistant(id, requestId, usage, fields = {}) {
  const { model = 'claude-sonnet-4-6', timestamp = new Date(now).toISOString(), ...rest } = fields;
  return JSON.stringify({
    type: 'assistant', timestamp, requestId, sessionId: 'private-session-id', cwd: '/private-project/path',
    gitBranch: 'private-git-branch', ...rest,
    message: { id, model, usage, content: [{ type: 'text', text: 'private-transcript-text' }] },
  }) + '\n';
}

test('Claude indexes multiple transcript roots, deduplicates responses and prices only known token categories', async t => {
  const root = await tempDirectory(t, 'AgentDeck Claude analytics ');
  const home = join(root, 'private-claude-home');
  const second = join(root, 'other-claude-home');
  const directory = join(root, 'analytics');
  const path = join(home, 'projects', 'private-project', 'private-session.jsonl');
  const copy = join(second, 'projects', 'second-project', 'copied-session.jsonl');
  const subagent = join(second, 'projects', 'second-project', 'session', 'subagents', 'nested.jsonl');
  const repository = join(root, 'private-workspaces', 'ExampleRepo');
  const child = join(repository, 'packages', 'ApiFolder');
  const linked = join(root, 'private-linked', 'Worktree');
  const worktreeGitDirectory = join(repository, '.git', 'worktrees', 'branch');
  await Promise.all([child, linked, worktreeGitDirectory].map(path => mkdir(path, { recursive: true })));
  await writeFile(join(linked, '.git'), `gitdir: ${worktreeGitDirectory}\n`);
  await Promise.all([path, subagent].map(file => mkdir(dirname(file), { recursive: true })));
  const credentials = join(home, '.credentials.json');
  await writeFile(credentials, 'fixture-private-credentials');

  const original = assistant('private-message-one', 'private-request-one', { input_tokens: 20, output_tokens: 2 }, { cwd: child });
  const noTtl = assistant('private-message-two', 'private-request-two',
    { input_tokens: 5, output_tokens: 1, cache_creation_input_tokens: 10 }, { cwd: child });
  const unknown = assistant('private-message-three', 'private-request-three',
    { input_tokens: 3, output_tokens: 1 }, { model: 'unknown-local-model', sessionId: 'another-private-session', cwd: undefined });
  const detailed = { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 40, cache_creation_input_tokens: 8,
    cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 3 } };
  await writeFile(path, original + noTtl);
  await writeFile(copy, original + unknown);
  await writeFile(subagent, 'malformed row\n' + assistant('private-message-one', undefined, detailed, { cwd: linked }));

  const state = new AnalyticsStateStore(directory);
  const store = new AnalyticsIndexStore(directory);
  const cache = new LiteLlmPricingCache(directory, () => assert.fail('refresh must not fetch pricing'));
  const worker = new AnalyticsWorkerClient();
  const reads = [];
  let time = now;
  const collect = () => new ClaudeAnalyticsCollector({
    homes: () => claudeHomes({ CLAUDE_CONFIG_DIR: `${home},${second},${home}` }), state, store, clock: () => time++,
    createPricing: json => new PricingCatalog(new PricingOverrides(json), cache),
    worker: {
      async scan(request, ...args) {
        for (const cursor of Object.values(request.previous)) assert.equal(cursor.claudeUsage, undefined);
        const result = await worker.scan(request, ...args);
        reads.push(result.bytesRead);
        return result;
      },
    },
  }).refresh({ signal: new AbortController().signal, reportProgress() {} });

  const initial = await collect();
  const bucket = initial.buckets[bucketKey];
  assert.equal(bucket.turns, 3);
  assert.equal(bucket.sessions, 2);
  assert.equal(bucket.inputTokens, 18);
  assert.equal(bucket.cacheReadTokens, 40);
  assert.equal(bucket.cacheWrite5mTokens, 5);
  assert.equal(bucket.cacheWrite1hTokens, 3);
  assert.equal(bucket.cacheWriteUnknownTokens, 10);
  assert.equal(bucket.outputTokens, 6);
  assert.deepEqual(initial.apiEquivalentCost, { usd: 0.00016875, pricedTokens: 68, totalTokens: 82, pricingCoverage: 68 / 82 });
  const projects = snapshot => Object.values(snapshot.buckets[bucketKey].byProjectHandle)
    .sort((left, right) => left.label.localeCompare(right.label));
  assert.deepEqual(projects(initial), [
    { label: 'ExampleRepo', tokens: 78, turns: 2, pricedTokens: 68, costUsd: 0.00016875 },
    { label: 'Unattributed', tokens: 4, turns: 1, pricedTokens: 0, costUsd: 0 },
  ]);
  assert.ok(Object.keys(bucket.byProjectHandle).every(handle => /^[a-f0-9]{64}$/.test(handle)));
  assert.deepEqual(initial.sessionRows.map(row => row.usage.totalTokens).sort((a, b) => a - b), [4, 78]);
  const indexes = (await readdir(directory)).filter(name => /^claude-[a-f0-9]{64}\.index\.json$/.test(name));
  assert.equal(indexes.length, 2);
  for (const name of indexes) {
    const stored = await readFile(join(directory, name), 'utf8');
    assert.doesNotMatch(stored, /private-|other-claude-home|nested\.jsonl/);
  }
  assert.equal(await readFile(credentials, 'utf8'), 'fixture-private-credentials');
  assert.ok(reads.every(bytes => bytes > 0));
  assert.deepEqual(await collect(), initial);
  assert.deepEqual(reads.slice(-2), [0, 0]);

  for (const name of indexes) {
    const indexPath = join(directory, name);
    const legacy = JSON.parse(await readFile(indexPath, 'utf8'));
    for (const file of Object.values(legacy.files)) {
      delete file.claudeProjects;
      for (const row of file.claudeUsage) delete row.project;
    }
    await writeFile(indexPath, JSON.stringify(legacy));
  }
  assert.deepEqual(projects(await collect()), projects(initial));
  assert.ok(reads.slice(-2).every(bytes => bytes > 0));

  await state.updatePreferences({ projectGrouping: 'folder' });
  assert.deepEqual(projects(await collect()).map(({ label, tokens }) => [label, tokens]),
    [['ApiFolder', 16], ['Unattributed', 4], ['Worktree', 62]]);
  assert.deepEqual(reads.slice(-2), [0, 0]);
  await state.updatePreferences({ projectGrouping: 'flat' });
  assert.deepEqual(projects(await collect()).map(({ label, tokens }) => [label, tokens]),
    [['All projects', 78], ['Unattributed', 4]]);
  assert.deepEqual(reads.slice(-2), [0, 0]);

  await state.updatePreferences({ claudePricingBackend: 'bedrock' });
  assert.ok(Math.abs((await collect()).apiEquivalentCost.usd - 0.00016875 * 1.1) < 1e-12);
  assert.deepEqual(reads.slice(-2), [0, 0]);
  const delta = assistant('private-message-one', 'private-request-one', { ...detailed, output_tokens: 6 }, { cwd: child });
  await appendFile(path, delta);
  const appended = await collect();
  assert.equal(appended.buckets[bucketKey].turns, 3);
  assert.equal(appended.apiEquivalentCost.totalTokens, 84);
  assert.deepEqual(reads.slice(-2), [Buffer.byteLength(delta), 0]);
  await unlink(path);
  const remaining = await collect();
  assert.equal(remaining.apiEquivalentCost.totalTokens, 66);
  assert.equal(remaining.buckets[bucketKey].turns, 2);
  assert.deepEqual(reads.slice(-1), [0]);
  await unlink(subagent);
  const restored = await collect();
  assert.equal(restored.apiEquivalentCost.totalTokens, 26);
  assert.equal(restored.buckets[bucketKey].turns, 2);
  assert.deepEqual(reads.slice(-1), [0]);
});
