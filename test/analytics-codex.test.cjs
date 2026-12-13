const assert = require('node:assert/strict');
const { appendFile, copyFile, mkdir, readFile, readdir, rename, unlink, writeFile } = require('node:fs/promises');
const { basename, dirname, join } = require('node:path');
const { test } = require('node:test');
const { AnalyticsIndexStore, AnalyticsStateStore, AnalyticsWorkerClient, CodexAnalyticsCollector,
  LiteLlmPricingCache, PricingCatalog, PricingOverrides, UsageAnalyticsCoordinator,
  UsageAnalyticsRegistry } = require('../dist/runtime/analytics');
const { tempDirectory } = require('./helpers/fixture.cjs');

const hour = 60 * 60 * 1000;
const startedAt = Date.parse('2026-12-09T08:15:00Z');

function usage(input, total, turnId = 'private-turn', at = startedAt) {
  return JSON.stringify({ type: 'event_msg', timestamp: new Date(at).toISOString(), payload: {
    type: 'token_count', turn_id: turnId,
    info: {
      last_token_usage: { input_tokens: input, cached_input_tokens: 4, output_tokens: 2, reasoning_output_tokens: 9 },
      total_token_usage: { input_tokens: total, output_tokens: 2 },
    },
  } }) + '\n';
}

async function fixture(t, proofBudget) {
  const root = await tempDirectory(t, 'AgentDeck Codex analytics ');
  const home = join(root, 'codex-home');
  const directory = join(root, 'analytics');
  const day = join(home, 'sessions', '2026', '12', '09');
  const filename = 'rollout-2026-12-09T08-00-00-private-session.jsonl';
  await mkdir(day, { recursive: true });
  const worker = new AnalyticsWorkerClient();
  const state = new AnalyticsStateStore(directory);
  const cache = new LiteLlmPricingCache(directory, () => assert.fail('refresh must not fetch pricing'));
  const reads = [];
  let now = startedAt;
  const createCoordinator = () => {
    const collector = new CodexAnalyticsCollector({ home, state,
      createPricing: json => new PricingCatalog(new PricingOverrides(json), cache),
      store: new AnalyticsIndexStore(directory), clock: () => now++, worker: {
        async scan(request, ...args) {
          if (proofBudget && request.codex?.proofTargets) request = { ...request, maxBytes: proofBudget };
          const result = await worker.scan(request, ...args);
          reads.push(result.bytesRead);
          return result;
        },
      },
    });
    const coordinator = new UsageAnalyticsCoordinator(new UsageAnalyticsRegistry([collector]));
    t.after(() => coordinator.dispose());
    return coordinator;
  };
  return { home, directory, path: join(day, filename), createCoordinator, reads, state };
}

test('Codex analytics publish resumable checkpoints and reuse them across collector instances', async t => {
  const { directory, path, createCoordinator, reads, state } = await fixture(t);
  const model = JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex', effort: 'high', turn_id: 'private-turn' } });
  await writeFile(path, `${model}\n${usage(12, 12)}`);
  const first = await createCoordinator().refresh('codex');
  const key = '2026-12-09T08';
  const unattributed = await state.handle('project', 'Codex analytics unattributed');
  assert.deepEqual(first.buckets[key], {
    turns: 1, sessions: 1, inputTokens: 12, outputTokens: 2, cacheReadTokens: 4, reasoningTokens: 2,
    totalTokens: 14, pricedTokens: 14, costUsd: 0.0000427,
    byModel: { 'gpt-5.3-codex': { turns: 1, tokens: 14, costUsd: 0.0000427, effort: 'high',
      pricingTokens: { freshInput: 8, cacheRead: 4, output: 2 } } },
    byProjectHandle: { [unattributed]: { label: 'Unattributed', turns: 1, tokens: 14, pricedTokens: 14, costUsd: 0.0000427 } },
  });
  assert.equal(first.capabilities.costs, true);
  assert.equal(first.capabilities.projects, true);

  const [indexFile] = (await readdir(directory)).filter(entry => entry.endsWith('.index.json'));
  assert.match(indexFile, /^codex-[a-f0-9]{64}\.index\.json$/);
  const indexPath = join(directory, indexFile);
  const initial = await readFile(indexPath, 'utf8');
  assert.doesNotMatch(initial, /private-session|private-turn|codex-home/);
  assert.deepEqual(await createCoordinator().refresh('codex'), first);
  assert.equal(reads.at(-1), 0);
  assert.equal(await readFile(indexPath, 'utf8'), initial);

  const legacy = JSON.parse(initial);
  for (const file of Object.values(legacy.files)) {
    delete file.codex.pricingInputs;
    for (const bucket of Object.values(file.buckets)) {
      for (const usage of Object.values(bucket.byModel)) delete usage.pricingTokens;
    }
  }
  await writeFile(indexPath, JSON.stringify(legacy));
  const migrated = await createCoordinator().refresh('codex');
  assert.deepEqual(migrated.buckets, first.buckets);
  assert.equal(reads.at(-1), Buffer.byteLength(`${model}\n${usage(12, 12)}`));
  assert.deepEqual(await createCoordinator().refresh('codex'), migrated);
  assert.equal(reads.at(-1), 0);

  const delta = usage(12, 12) + usage(7, 19);
  await appendFile(path, delta);
  const appended = await createCoordinator().refresh('codex');
  assert.equal(reads.at(-1), Buffer.byteLength(delta));
  assert.equal(appended.buckets[key].totalTokens, 23);
  assert.equal(appended.buckets[key].turns, 1);
  assert.equal(appended.buckets[key].sessions, 1);
  assert.equal(appended.buckets[key].byModel['gpt-5.3-codex'].tokens, 23);

  await writeFile(`${path}.new`, usage(5, 5, 'replacement-turn'));
  await rename(`${path}.new`, path);
  const replaced = await createCoordinator().refresh('codex');
  assert.equal(replaced.buckets[key].totalTokens, 7);
  assert.deepEqual(replaced.buckets[key].byModel, {});

  await unlink(path);
  assert.deepEqual((await createCoordinator().refresh('codex')).buckets, {});
});

test('Codex reprices saved token categories and reports partial coverage without reading rollout bytes', async t => {
  const { directory, path, createCoordinator, reads, state } = await fixture(t);
  const models = ['gpt-5.3-codex', 'local-cache-model', 'claude-sonnet-unknown', 'free-model'];
  const lines = models.map((model, index) => {
    const turnId = `turn-${index}`;
    const context = JSON.stringify({ type: 'turn_context', payload: { model, turn_id: turnId } });
    return `${context}\n${usage(12, 24 + index * 12, turnId, startedAt + index + 2)}`;
  });
  await writeFile(path, session('private-session', startedAt - 1000, { source: 'vscode' }) + usage(12, 12) + lines.join(''));
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'pricing-cache.json'), JSON.stringify({
    schemaVersion: 1, fetchedAt: new Date(startedAt).toISOString(), entryCount: 1,
    rates: { 'local-cache-model': { input: 1, output: 2, cacheRead: 0.25 } },
  }));
  const coordinator = createCoordinator();
  const first = await coordinator.refresh('codex');
  assert.equal(first.apiEquivalentCost.pricedTokens, 28);
  assert.equal(first.apiEquivalentCost.totalTokens, 70);
  assert.equal(first.apiEquivalentCost.pricingCoverage, 28 / 70);
  assert.equal(first.buckets['2026-12-09T08'].byModel['local-cache-model'].costUsd, 0.000013);

  const indexPath = join(directory, (await readdir(directory)).find(name => name.endsWith('.index.json')));
  const initial = await readFile(indexPath, 'utf8');
  const [file] = Object.values(JSON.parse(initial).files);
  assert.equal(file.buckets['2026-12-09T08'].costUsd, 0);
  assert.equal(file.buckets['2026-12-09T08'].pricedTokens, 0);
  await state.updatePreferences({ customModelPricingJson: JSON.stringify({
    'gpt-5.3-codex': 'ignore', 'local-cache-model': { input: 2, output: 3 }, 'free-model': 0,
  }) });
  const repriced = await coordinator.refresh('codex');
  assert.deepEqual(repriced.apiEquivalentCost, {
    usd: 0.000022, pricedTokens: 24, totalTokens: 70, pricingCoverage: 24 / 70,
  });
  assert.equal(repriced.sessionRows[0].usage.costUsd, 0.000022);
  assert.equal(repriced.sessionRows[0].usage.pricedTokens, 24);
  assert.equal(reads.at(-1), 0);
  assert.equal(await readFile(indexPath, 'utf8'), initial);
});

function session(id, at, metadata = {}, ordinal = 0) {
  return JSON.stringify({ type: 'session_meta', ordinal, timestamp: new Date(at).toISOString(), payload: { id, ...metadata } }) + '\n';
}

test('Codex projects native roles and counts structural activity once across forks and appends', async t => {
  const { directory, path, createCoordinator, reads } = await fixture(t);
  const child = join(dirname(path), 'rollout-private-branch.jsonl');
  const reviewer = join(dirname(path), 'rollout-private-reviewer.jsonl');
  const row = (type, payload, at) => JSON.stringify({ type, timestamp: new Date(at).toISOString(), payload }) + '\n';
  const tool = (id, name, at, type = 'function_call') => row('response_item', {
    type, call_id: id, name, arguments: 'private-tool-arguments',
  }, at);
  const copy = tool('private-patch-id', 'apply_patch', startedAt, 'custom_tool_call') +
    tool('private-tool-id', 'private-tool-name', startedAt + 1);
  const prefix = copy + tool('private-tool-id', 'private-tool-name', startedAt + 1) +
    row('response_item', { type: 'function_call_output', call_id: 'private-tool-id', output: 'private-tool-output' }, startedAt + 2) +
    usage(10, 10, 'root-turn', startedAt + 3);
  const compact = at => row('compacted', { message: 'private-compaction-text' }, at) +
    row('event_msg', { type: 'context_compacted' }, at);
  const rootHeader = session('private-root', startedAt - 1000, { source: 'vscode' });
  const childAt = startedAt + 2000;
  const reviewerAt = startedAt + 3000;
  await writeFile(path, rootHeader + prefix + compact(startedAt + 1000));
  await writeFile(child, session('private-child', childAt, { thread_source: 'subagent', parent_thread_id: 'private-root' }) +
    session('private-root', startedAt - 1000, { source: 'vscode' }, 1) + prefix +
    tool('child-tool', 'exec_command', childAt) + tool('child-patch', 'apply_patch', childAt + 1) +
    usage(5, 5, 'child-turn', childAt + 2));
  await writeFile(reviewer, session('private-reviewer', reviewerAt, {
    thread_source: 'guardian_review', parent_thread_id: 'private-child', forked_from_id: 'private-root',
  }) + prefix + compact(reviewerAt));

  const key = '2026-12-09T08';
  const indexed = await createCoordinator().refresh('codex');
  const [approval, subagent, root] = indexed.sessionRows;
  assert.deepEqual(indexed.sessionRows.map(entry => entry.role), ['approval-reviewer', 'subagent', 'root']);
  assert.equal(approval.parentSessionKey, subagent.sessionKey);
  assert.equal(subagent.parentSessionKey, root.sessionKey);
  assert.deepEqual([root.usage.toolCalls, root.usage.patchCalls, root.usage.postPatchToolCalls, root.usage.compactions], [2, 1, 1, 1]);
  assert.equal(subagent.usage.postPatchToolCalls, undefined);
  assert.equal(approval.usage.totalTokens, 0);
  assert.equal(approval.usage.compactions, 1);
  assert.deepEqual([indexed.buckets[key].totalTokens, indexed.buckets[key].sessions], [19, 3]);
  const structural = bucket => [bucket.toolCalls, bucket.patchCalls, bucket.postPatchToolCalls, bucket.compactions];
  assert.deepEqual(structural(indexed.buckets[key]), [4, 2, 1, 2]);

  const afterPatch = tool('child-later', 'exec_command', childAt + 200);
  await appendFile(child, afterPatch + afterPatch + row('event_msg', { type: 'task_complete' }, childAt + 201) +
    tool('child-new-turn', 'exec_command', childAt + 202));
  const appended = await createCoordinator().refresh('codex');
  assert.deepEqual(structural(appended.buckets[key]), [6, 2, 2, 2]);
  assert.equal(appended.sessionRows.find(entry => entry.role === 'subagent').usage.postPatchToolCalls, 1);
  assert.deepEqual(await createCoordinator().refresh('codex'), appended);
  assert.equal(reads.at(-1), 0);

  const [indexFile] = (await readdir(directory)).filter(entry => entry.endsWith('.index.json'));
  const privateValues = /private-(?:root|child|reviewer|tool|patch|compaction)/;
  assert.doesNotMatch(await readFile(join(directory, indexFile), 'utf8'), privateValues);
  assert.doesNotMatch(JSON.stringify(appended), privateValues);
});

test('Codex removes a verified fork prefix and restores its usage when the parent goes missing', async t => {
  const { directory, path, createCoordinator, reads } = await fixture(t);
  const child = join(dirname(path), 'rollout-fork.jsonl');
  const unverified = join(dirname(path), 'rollout-fork-unverified.jsonl');
  const parentAt = startedAt - 1000;
  const childAt = startedAt + 1000;
  const firstUsage = usage(10, 10, 'private-parent-turn');
  const header = session('private-parent', parentAt);
  const key = '2026-12-09T08';
  const lineage = { source: { subagent: { thread_spawn: { parent_thread_id: 'private-parent' } } } };
  await writeFile(child, session('private-child', childAt, lineage) + session('private-parent', parentAt, {}, 1) +
    firstUsage + usage(10, 10, 'private-child-turn', childAt));
  const orphan = await createCoordinator().refresh('codex');
  assert.equal(orphan.buckets[key].totalTokens, 24);
  assert.equal(orphan.buckets[key].sessions, 1);

  // The parent has work after the fork, so verification must find its earlier prefix.
  await writeFile(path, header + firstUsage + usage(20, 30, 'private-later-turn', childAt + 1000));
  await writeFile(unverified, session('private-other', childAt, { forked_from_id: 'private-parent' }) +
    usage(10, 10, 'private-unrelated-turn') + usage(5, 15, 'private-other-turn', childAt));
  const resolved = await createCoordinator().refresh('codex');
  assert.equal(resolved.buckets[key].totalTokens, 65);
  assert.equal(resolved.buckets[key].sessions, 3);
  assert.equal(resolved.buckets[key].turns, 5);
  assert.deepEqual(await createCoordinator().refresh('codex'), resolved);
  assert.equal(reads.at(-1), 0);
  const [indexFile] = (await readdir(directory)).filter(entry => entry.endsWith('.index.json'));
  assert.doesNotMatch(await readFile(join(directory, indexFile), 'utf8'), /private-(?:child|parent|other|unrelated)/);

  const later = usage(30, 60, 'private-new-parent-turn', childAt + 2000);
  await appendFile(path, later);
  const appended = await createCoordinator().refresh('codex');
  assert.equal(appended.buckets[key].totalTokens, 97);
  assert.equal(reads.at(-1), Buffer.byteLength(later));

  await unlink(path);
  const restored = await createCoordinator().refresh('codex');
  assert.equal(restored.buckets[key].totalTokens, 43);
  assert.equal(restored.buckets[key].sessions, 2);
});

test('Codex persists a parent prefix probe across bounded worker passes', async t => {
  const { path, createCoordinator, reads } = await fixture(t, 2048);
  const child = join(dirname(path), 'rollout-fork-budget.jsonl');
  const childAt = startedAt + 1000;
  const prefix = Array.from({ length: 18 }, (_, position) => usage(8, (position + 1) * 8, `private-turn-${position}`)).join('');
  await writeFile(path, session('private-parent', startedAt - 1000) + prefix + usage(8, 152, 'later-turn', childAt + 1));
  await writeFile(child, session('private-child', childAt, { forked_from_id: 'private-parent' }) +
    prefix + usage(8, 8, 'child-turn', childAt));
  const key = '2026-12-09T08';
  const accounted = 20 * 10;
  assert.equal((await createCoordinator().refresh('codex')).buckets[key].totalTokens, accounted + 18 * 10);
  for (let pass = 0; pass < 5; pass++) {
    const snapshot = await createCoordinator().refresh('codex');
    if (snapshot.buckets[key].totalTokens !== accounted) continue;
    assert.deepEqual(await createCoordinator().refresh('codex'), snapshot);
    assert.equal(reads.at(-1), 0);
    return;
  }
  assert.fail('Expected the persisted probe to prove the prefix across passes.');
});

test('Codex removes nested fork copies even when the oldest rollout disappears', async t => {
  const { path, createCoordinator, reads } = await fixture(t);
  const child = join(dirname(path), 'rollout-child.jsonl');
  const grandchild = join(dirname(path), 'rollout-grandchild.jsonl');
  const childAt = startedAt + 1000;
  const grandchildAt = childAt + 1000;
  const rootUsage = usage(10, 10, 'root-turn');
  const childUsage = usage(20, 20, 'child-turn', childAt);
  await writeFile(path, session('root', startedAt - 1000) + rootUsage);
  await writeFile(child, session('child', childAt, { forked_from_id: 'root' }) + rootUsage + childUsage);
  await writeFile(grandchild, session('grandchild', grandchildAt, { forked_from_id: 'child' }) +
    rootUsage + childUsage + usage(30, 30, 'grandchild-turn', grandchildAt));
  const key = '2026-12-09T08';
  const withRoot = await createCoordinator().refresh('codex');
  assert.equal(withRoot.buckets[key].totalTokens, 66);
  assert.equal(withRoot.buckets[key].sessions, 3);

  await unlink(path);
  const withoutRoot = await createCoordinator().refresh('codex');
  assert.equal(withoutRoot.buckets[key].totalTokens, 66);
  assert.equal(withoutRoot.buckets[key].sessions, 2);
  assert.equal(reads.at(-1), 0);
});

test('Codex converts a long rollout to UTC-day buckets without losing counts or pricing inputs', async t => {
  const { path, createCoordinator, reads } = await fixture(t);
  const lines = Array.from({ length: 721 }, (_, position) => {
    const turnId = `turn-${position}`;
    const context = JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex', turn_id: turnId } });
    return `${context}\n${usage(10, (position + 1) * 10, turnId, startedAt + position * hour)}`;
  });
  await writeFile(path, lines.join(''));
  const index = await createCoordinator().refresh('codex');
  const entries = Object.entries(index.buckets);
  assert.ok(entries.every(([day]) => /^\d{4}-\d{2}-\d{2}$/.test(day)));
  assert.equal(entries.reduce((sum, [, bucket]) => sum + bucket.totalTokens, 0), 721 * 12);
  assert.equal(entries.reduce((sum, [, bucket]) => sum + bucket.turns, 0), 721);
  assert.equal(entries.reduce((sum, [, bucket]) => sum + bucket.sessions, 0), 1);
  assert.equal(index.apiEquivalentCost.pricedTokens, 721 * 12);
  assert.ok(Math.abs(index.apiEquivalentCost.usd - 721 * 0.0000392) < 1e-12);
  assert.deepEqual(await createCoordinator().refresh('codex'), index);
  assert.equal(reads.at(-1), 0);
});

test('Codex reconciles verified copies across active and archived rollouts', async t => {
  const { home, path, createCoordinator, reads } = await fixture(t);
  const directory = join(home, 'archived_sessions');
  const archived = join(directory, basename(path));
  const unrelated = join(directory, 'rollout-different.jsonl');
  const key = '2026-12-09T08';
  const hidden = JSON.stringify({ type: 'response_item', payload: { text: 'a'.repeat(2 * 64 * 1024) } }) + '\n';
  const rollout = hidden + usage(10, 10);
  await writeFile(path, rollout);
  await createCoordinator().refresh('codex');
  await mkdir(directory);
  await copyFile(path, archived);
  // Matching size and usage counters alone cannot prove two rollouts are copies.
  await writeFile(unrelated, rollout.replace('aaaa', 'bbbb'));

  const combined = await createCoordinator().refresh('codex');
  assert.equal(combined.buckets[key].totalTokens, 24);
  assert.equal(combined.buckets[key].sessions, 2);
  assert.deepEqual(await createCoordinator().refresh('codex'), combined);
  assert.equal(reads.at(-1), 0);

  await appendFile(path, usage(18, 28, 'new-turn'));
  const diverged = await createCoordinator().refresh('codex');
  assert.equal(diverged.buckets[key].totalTokens, 56);
  assert.equal(diverged.buckets[key].sessions, 3);
  assert.ok(reads.at(-1) < 64 * 1024);
  await unlink(path);
  const archiveOnly = await createCoordinator().refresh('codex');
  assert.equal(archiveOnly.buckets[key].totalTokens, 24);
  assert.equal(archiveOnly.buckets[key].sessions, 2);
  assert.equal(reads.at(-1), 0);
});

test('Codex attributes projects via Git worktrees, reprojects groupings from cache, and strips raw paths', async t => {
  const { directory, path, createCoordinator, reads, state } = await fixture(t);
  const workspaces = await tempDirectory(t, 'AgentDeck Codex workspaces ');
  const repo = join(workspaces, 'AlphaRepo');
  const nested = join(repo, 'packages', 'core');
  const worktree = join(workspaces, 'AlphaRepo-wt');
  const gitdir = join(repo, '.git', 'worktrees', 'alpha-wt');
  const standalone = join(workspaces, 'SoloFolder');
  await mkdir(nested, { recursive: true });
  await mkdir(gitdir, { recursive: true });
  await mkdir(worktree, { recursive: true });
  await mkdir(standalone, { recursive: true });
  await writeFile(join(worktree, '.git'), `gitdir: ${gitdir}\n`);

  const model = turnId => JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex', turn_id: turnId } }) + '\n';
  await writeFile(path, session('repo-session', startedAt - 1000, { cwd: nested, source: 'vscode' }) +
    model('repo-turn') + usage(12, 12, 'repo-turn', startedAt));
  const worktreeRollout = join(dirname(path), 'rollout-worktree.jsonl');
  await writeFile(worktreeRollout, session('wt-session', startedAt - 500, { cwd: worktree, source: 'cli' }) +
    model('wt-turn') + usage(10, 10, 'wt-turn', startedAt + 1000));
  const soloRollout = join(dirname(path), 'rollout-solo.jsonl');
  await writeFile(soloRollout, JSON.stringify({ type: 'turn_context', payload: { cwd: standalone, model: 'gpt-5.3-codex', turn_id: 'solo-turn' } }) +
    '\n' + usage(8, 8, 'solo-turn', startedAt + 2000));

  const key = '2026-12-09T08';
  const coordinator = createCoordinator();
  const repoGrouped = await coordinator.refresh('codex');
  assert.equal(repoGrouped.capabilities.projects, true);
  const byLabel = snapshot => Object.fromEntries(Object.values(snapshot.buckets[key].byProjectHandle)
    .map(entry => [entry.label, { tokens: entry.tokens, turns: entry.turns, pricedTokens: entry.pricedTokens }]));
  assert.deepEqual(byLabel(repoGrouped), {
    AlphaRepo: { tokens: 26, turns: 2, pricedTokens: 26 },
    SoloFolder: { tokens: 10, turns: 1, pricedTokens: 10 },
  });

  // Switching grouping reprojects from cached checkpoints without reading rollout bytes.
  await state.updatePreferences({ projectGrouping: 'folder' });
  const folderGrouped = await createCoordinator().refresh('codex');
  assert.equal(reads.at(-1), 0);
  assert.deepEqual(byLabel(folderGrouped), {
    core: { tokens: 14, turns: 1, pricedTokens: 14 },
    'AlphaRepo-wt': { tokens: 12, turns: 1, pricedTokens: 12 },
    SoloFolder: { tokens: 10, turns: 1, pricedTokens: 10 },
  });

  await state.updatePreferences({ projectGrouping: 'flat' });
  const flatGrouped = await createCoordinator().refresh('codex');
  assert.equal(reads.at(-1), 0);
  assert.deepEqual(byLabel(flatGrouped), {
    'All projects': { tokens: 36, turns: 3, pricedTokens: 36 },
  });

  // Existing V1 checkpoints without projectAttribution remain valid and hydrate cleanly.
  await state.updatePreferences({ projectGrouping: 'repo' });
  const [indexFile] = (await readdir(directory)).filter(entry => entry.endsWith('.index.json'));
  const indexPath = join(directory, indexFile);
  const persisted = await readFile(indexPath, 'utf8');
  assert.doesNotMatch(persisted, /AgentDeck Codex workspaces|packages|worktrees|gitdir/);
  assert.doesNotMatch(JSON.stringify(repoGrouped), /AgentDeck Codex workspaces|packages|worktrees|gitdir/);

  const legacy = JSON.parse(persisted);
  for (const file of Object.values(legacy.files)) {
    delete file.codex.project;
    delete file.codex.projectAttribution;
  }
  await writeFile(indexPath, JSON.stringify(legacy));
  const hydrated = await createCoordinator().hydrate('codex', new AbortController().signal);
  assert.deepEqual(byLabel(hydrated), { Unattributed: { tokens: 36, turns: 3, pricedTokens: 36 } });
  const recovered = await createCoordinator().refresh('codex');
  assert.deepEqual(byLabel(recovered), {
    AlphaRepo: { tokens: 26, turns: 2, pricedTokens: 26 },
    SoloFolder: { tokens: 10, turns: 1, pricedTokens: 10 },
  });
});
