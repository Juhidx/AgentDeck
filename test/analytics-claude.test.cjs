const assert = require('node:assert/strict');
const { appendFile, mkdir, readFile, readdir, rmdir, symlink, unlink, writeFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { AnalyticsIndexStore, AnalyticsStateStore, AnalyticsWorkerClient, ClaudeAnalyticsCollector,
  LiteLlmPricingCache, PricingCatalog, PricingOverrides } = require('../dist/runtime/analytics');
const { claudeHomes } = require('../dist/runtime/paths');
const { ClaudeProjectResolver } = require('../dist/runtime/analytics/claude-projects');
const { tempDirectory } = require('./helpers/fixture.cjs');

const now = Date.parse('2026-12-09T08:18:00Z');
const bucketKey = '2026-12-09T08';

test('Windows Claude folder handles survive the removal of a mixed-case project under an aliased parent',
  { skip: process.platform !== 'win32' }, async t => {
    const root = await tempDirectory(t, 'AgentDeck Claude folder handle ');
    const parent = join(root, 'RealParent');
    const alias = join(root, 'AliasedParent');
    await mkdir(parent);
    await symlink(parent, alias, 'junction');
    const project = join(parent, 'MixedCaseProject');
    await mkdir(project);
    const aliasPath = join(alias, 'MixedCaseProject');
    const existing = new ClaudeProjectResolver('fixture').resolve(aliasPath);
    await rmdir(project);
    const removed = new ClaudeProjectResolver('fixture').resolve(aliasPath);
    assert.equal(removed.handle, existing.handle);
    assert.equal(removed.attribution.folderLabel, 'MixedCaseProject');
  });

function assistant(id, requestId, usage, fields = {}) {
  const { model = 'claude-sonnet-4-6', timestamp = new Date(now).toISOString(),
    content = [{ type: 'text', text: 'private-transcript-text' }], ...rest } = fields;
  return JSON.stringify({
    type: 'assistant', timestamp, requestId, sessionId: 'private-session-id', cwd: '/private-project/path',
    gitBranch: 'feature/analytics', ...rest,
    message: { id, model, usage, content },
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
    { input_tokens: 5, output_tokens: 1, cache_creation_input_tokens: 10 }, { cwd: child, gitBranch: 'sk-private-fixture-secret' });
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
  assert.equal(initial.capabilities.branches, true);
  assert.deepEqual(initial.branchRows.map(({ label, projectLabel, turns, tokens, pricedTokens }) =>
    [label, projectLabel, turns, tokens, pricedTokens]), [['feature/analytics', 'ExampleRepo', 1, 62, 62]]);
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
      delete file.claudeAttribution;
      for (const row of file.claudeUsage) {
        delete row.project;
        delete row.branch;
      }
    }
    await writeFile(indexPath, JSON.stringify(legacy));
  }
  const backfilled = await collect();
  assert.deepEqual(projects(backfilled), projects(initial));
  assert.deepEqual(backfilled.branchRows, initial.branchRows);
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

test('Claude content analysis backfills on opt-in, calibrates locally and persists numeric evidence only', async t => {
  const root = await tempDirectory(t, 'AgentDeck Claude content ');
  const home = join(root, 'claude');
  const directory = join(root, 'analytics');
  const transcripts = join(home, 'projects', 'private-project');
  await mkdir(transcripts, { recursive: true });
  const path = join(transcripts, 'original.jsonl');
  const copy = join(transcripts, 'copied.jsonl');
  const user = (uuid, content) => JSON.stringify({
    uuid, type: 'user', timestamp: '2026-12-09T07:59:59Z', message: { content },
  }) + '\n';
  const prompt = 'private-prompt';
  const result = 'private-tool-result';
  const response = 'private-assistant-text';
  const reasoning = 'private-assistant-thinking';
  const toolInput = { arg: 'private-tool-argument' };
  const skillInput = { skill: 'private-skill-name' };
  const input = user('private-user-id', [{ type: 'text', text: prompt },
    { type: 'tool_result', content: [{ type: 'text', text: result }, { type: 'image', source: 'private-image' }] }]);
  const reply = (content, usage) => assistant('private-response-id', 'private-request-id', usage, { content });
  const text = reply([{ type: 'text', text: response }], { input_tokens: 40, cache_read_input_tokens: 60, output_tokens: 8 });
  const tools = reply([
    { type: 'thinking', thinking: reasoning, signature: 'private-signature' },
    { type: 'redacted_thinking', data: 'private-encrypted-thinking' },
    { type: 'tool_use', name: 'private-tool-name', input: toolInput },
    { type: 'tool_use', name: 'Skill', input: skillInput },
  ], { input_tokens: 40, cache_read_input_tokens: 60, output_tokens: 10 });
  await Promise.all([writeFile(path, input + text + tools), writeFile(copy, input + text)]);
  const state = new AnalyticsStateStore(directory);
  const worker = new AnalyticsWorkerClient();
  const scans = [];
  let byteBudget;
  const collector = new ClaudeAnalyticsCollector({
    homes: () => [home], state, store: new AnalyticsIndexStore(directory), clock: () => now,
    createPricing: json => new PricingCatalog(new PricingOverrides(json), new LiteLlmPricingCache(directory)),
    worker: {
      async scan(request, ...args) {
        const result = await worker.scan({ ...request, maxBytes: byteBudget }, ...args);
        assert.doesNotMatch(JSON.stringify(result), /private-/);
        scans.push({ analyze: request.claude.analyzeContent, read: result.bytesRead });
        return result;
      },
    },
  });
  const collect = () => collector.refresh({ signal: new AbortController().signal, reportProgress() {} });
  const initial = await collect();
  assert.equal(initial.contentAttribution, undefined);
  assert.equal(initial.capabilities.content, false);
  assert.equal(scans.at(-1).analyze, undefined);
  const indexName = (await readdir(directory)).find(name => name.endsWith('.index.json'));
  const indexPath = join(directory, indexName);
  assert.doesNotMatch(await readFile(indexPath, 'utf8'), /claudeInputs|outputContent|private-/);

  await state.updatePreferences({ enableContentAnalysis: true, calibrateContentFigures: true });
  byteBudget = Buffer.byteLength(input);
  const partial = await collect();
  assert.deepEqual(partial.buckets, initial.buckets);
  assert.equal(partial.contentAttribution.totalTokens, 0);
  assert.equal(partial.contentAttribution.categories.frameworkOverhead, 0);
  assert.equal(scans.at(-1).read, byteBudget);
  byteBudget = undefined;
  await state.updatePreferences({ calibrateContentFigures: false });
  const measured = await collect();
  const estimate = value => Math.ceil(Buffer.byteLength(value) / 4);
  const expected = {
    prompts: estimate(prompt), toolResults: estimate(result), assistantText: estimate(response), thinking: estimate(reasoning),
    toolCalls: estimate(JSON.stringify(toolInput)), skills: estimate(JSON.stringify(skillInput)), frameworkOverhead: 0,
  };
  assert.deepEqual(measured.contentAttribution.categories, expected);
  assert.equal(measured.contentAttribution.buckets['2026-12-09T07'].prompts, expected.prompts);
  assert.equal(measured.contentAttribution.buckets[bucketKey].billedInput, 100);
  assert.equal(measured.contentAttribution.buckets[bucketKey].billedOutput, 10);
  assert.deepEqual(measured.buckets, initial.buckets);
  assert.deepEqual(scans.at(-1), { analyze: true, read: Buffer.byteLength(text + tools + input + text) });
  assert.doesNotMatch(await readFile(indexPath, 'utf8'), /private-/);

  await state.updatePreferences({ calibrateContentFigures: true });
  const calibrated = (await collect()).contentAttribution;
  const { prompts, toolResults, assistantText, thinking, toolCalls, skills, frameworkOverhead } = calibrated.categories;
  assert.equal(calibrated.calibrated, true);
  assert.equal(calibrated.totalTokens, 110);
  assert.equal(assistantText + thinking + toolCalls + skills, 10);
  assert.equal(prompts + toolResults + frameworkOverhead, 100);
  assert.equal(scans.at(-1).read, 0);

  await state.updatePreferences({ enableContentAnalysis: false });
  const laterInput = user('private-next', 'private-extra-prompt');
  await appendFile(path, laterInput);
  assert.equal((await collect()).contentAttribution, undefined);
  assert.deepEqual(scans.at(-1), { analyze: undefined, read: Buffer.byteLength(laterInput) });
  await state.updatePreferences({ enableContentAnalysis: true, calibrateContentFigures: false });
  assert.equal((await collect()).contentAttribution.categories.prompts, expected.prompts + estimate('private-extra-prompt'));
  assert.deepEqual(scans.at(-1), { analyze: true, read: Buffer.byteLength(input + text + tools + laterInput) });
  assert.doesNotMatch(await readFile(indexPath, 'utf8'), /private-/);
});

test('Claude attributes deduplicated usage to native workflow runs and agents', async t => {
  const root = await tempDirectory(t, 'AgentDeck Claude workflows ');
  const home = join(root, 'claude');
  const otherHome = join(root, 'copied-claude');
  const directory = join(root, 'analytics');
  const parent = join(home, 'projects', 'private-project', 'private-session.jsonl');
  const workflow = (profile, run, file) =>
    join(profile, 'projects', 'private-project', 'private-session', 'subagents', 'workflows', run, file);
  const first = workflow(home, 'wf_private-first', 'agent-private-a.jsonl');
  const second = workflow(home, 'wf_private-first', 'agent-private-b.jsonl');
  const otherRun = workflow(home, 'wf_private-second', 'agent-private-a.jsonl');
  const copy = workflow(otherHome, 'wf_private-first', 'agent-private-a.jsonl');
  const ignored = workflow(home, 'private-unsupported', 'agent-private-a.jsonl');
  const conflict = assistant('private-conflict', 'private-conflict-request', { output_tokens: 100 }, { gitBranch: 'HEAD' });
  const firstUsage = assistant('private-first', undefined, { output_tokens: 8 });
  const secondTimestamp = new Date(now + 60_000).toISOString();
  const logs = [
    [parent, assistant('private-first', 'private-first-request', { output_tokens: 12 })],
    [first, firstUsage + conflict],
    [copy, firstUsage],
    [second, assistant('private-second', 'private-second-request', { output_tokens: 5 }, { timestamp: secondTimestamp }) + conflict],
    [otherRun, assistant('private-other', 'private-other-request', { output_tokens: 3 })],
    [ignored, assistant('private-ignored', 'private-ignored-request', { output_tokens: 1000 })],
    [first.replace(/\.jsonl$/, '.meta.json'), 'private-agent-prompt'],
  ];
  await Promise.all(logs.map(async ([path, data]) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }));
  const state = new AnalyticsStateStore(directory);
  const store = new AnalyticsIndexStore(directory);
  const worker = new AnalyticsWorkerClient();
  const reads = [];
  const collector = new ClaudeAnalyticsCollector({
    homes: () => [home, otherHome], state, store, clock: () => now,
    createPricing: json => new PricingCatalog(new PricingOverrides(json), new LiteLlmPricingCache(directory)),
    worker: {
      async scan(request, ...args) {
        const result = await worker.scan(request, ...args);
        reads.push(result.bytesRead);
        return result;
      },
    },
  });
  const collect = () => collector.refresh({ signal: new AbortController().signal, reportProgress() {} });
  const snapshot = await collect();
  assert.equal(snapshot.buckets[bucketKey].totalTokens, 120);
  assert.equal(snapshot.buckets[bucketKey].turns, 4);
  assert.deepEqual(snapshot.workflowRows.map(({ turns, tokens, pricedTokens, agents }) =>
    [turns, tokens, pricedTokens, agents.map(agent => agent.tokens)]), [[2, 17, 17, [5, 12]], [1, 3, 3, [3]]]);
  assert.equal(snapshot.workflowRows[0].lastActiveAt, secondTimestamp);
  assert.ok(Math.abs(snapshot.workflowRows[0].costUsd - 17 * 15 / 1e6) < 1e-12);
  const indexes = (await readdir(directory)).filter(name => /^claude-.*\.index\.json$/.test(name));
  assert.equal(indexes.length, 2);
  for (const name of indexes) {
    const indexPath = join(directory, name);
    const stored = await readFile(indexPath, 'utf8');
    assert.doesNotMatch(stored, /private-|\.jsonl/);
    const legacy = JSON.parse(stored);
    for (const file of Object.values(legacy.files)) {
      delete file.claudeAttribution;
      for (const row of file.claudeUsage) delete row.workflow;
    }
    await writeFile(indexPath, JSON.stringify(legacy));
  }
  assert.deepEqual(await collect(), snapshot);
  assert.ok(reads.slice(-2).every(bytes => bytes > 0));
  assert.deepEqual(await collect(), snapshot);
  assert.deepEqual(reads.slice(-2), [0, 0]);

  await unlink(second);
  const remaining = await collect();
  assert.equal(remaining.buckets[bucketKey].totalTokens, 115);
  assert.deepEqual(remaining.workflowRows.map(row => row.tokens).sort((a, b) => a - b), [3, 112]);
  assert.deepEqual(reads.slice(-2), [0, 0]);
});
