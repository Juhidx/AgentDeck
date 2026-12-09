const assert = require('node:assert/strict');
const { appendFile, copyFile, mkdir, readFile, readdir, rename, unlink, writeFile } = require('node:fs/promises');
const { basename, dirname, join } = require('node:path');
const { test } = require('node:test');
const { AnalyticsIndexStore, AnalyticsStateStore, AnalyticsWorkerClient, CodexAnalyticsCollector,
  UsageAnalyticsCoordinator, UsageAnalyticsRegistry } = require('../dist/runtime/analytics');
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
  const reads = [];
  let now = startedAt;
  const createCoordinator = () => {
    const collector = new CodexAnalyticsCollector({ home, state: new AnalyticsStateStore(directory),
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
  return { home, directory, path: join(day, filename), createCoordinator, reads };
}

test('Codex analytics publish resumable checkpoints and reuse them across collector instances', async t => {
  const { directory, path, createCoordinator, reads } = await fixture(t);
  const model = JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex', effort: 'high', turn_id: 'private-turn' } });
  await writeFile(path, `${model}\n${usage(12, 12)}`);
  const first = await createCoordinator().refresh('codex');
  const key = '2026-12-09T08';
  assert.deepEqual(first.buckets[key], {
    turns: 1, sessions: 1, inputTokens: 12, outputTokens: 2, cacheReadTokens: 4, reasoningTokens: 2,
    totalTokens: 14, pricedTokens: 0, costUsd: 0,
    byModel: { 'gpt-5.3-codex': { turns: 1, tokens: 14, costUsd: 0, effort: 'high' } },
  });
  assert.equal(first.capabilities.costs, false);

  const [indexFile] = (await readdir(directory)).filter(entry => entry.endsWith('.index.json'));
  assert.match(indexFile, /^codex-[a-f0-9]{64}\.index\.json$/);
  const indexPath = join(directory, indexFile);
  const initial = await readFile(indexPath, 'utf8');
  assert.doesNotMatch(initial, /private-session|private-turn|codex-home/);
  assert.deepEqual(await createCoordinator().refresh('codex'), first);
  assert.equal(reads.at(-1), 0);
  assert.equal(await readFile(indexPath, 'utf8'), initial);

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

function session(id, at, metadata = {}, ordinal = 0) {
  return JSON.stringify({ type: 'session_meta', ordinal, timestamp: new Date(at).toISOString(), payload: { id, ...metadata } }) + '\n';
}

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

test('Codex converts a long rollout to UTC-day buckets without losing counts or rereading it', async t => {
  const { path, createCoordinator, reads } = await fixture(t);
  const lines = Array.from({ length: 721 }, (_, position) => usage(10, (position + 1) * 10,
    `turn-${position}`, startedAt + position * hour));
  await writeFile(path, lines.join(''));
  const index = await createCoordinator().refresh('codex');
  const entries = Object.entries(index.buckets);
  assert.ok(entries.every(([day]) => /^\d{4}-\d{2}-\d{2}$/.test(day)));
  assert.equal(entries.reduce((sum, [, bucket]) => sum + bucket.totalTokens, 0), 721 * 12);
  assert.equal(entries.reduce((sum, [, bucket]) => sum + bucket.turns, 0), 721);
  assert.equal(entries.reduce((sum, [, bucket]) => sum + bucket.sessions, 0), 1);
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
