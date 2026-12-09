const assert = require('node:assert/strict');
const { appendFile, copyFile, mkdir, readFile, readdir, rename, unlink, writeFile } = require('node:fs/promises');
const { basename, join } = require('node:path');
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

async function fixture(t) {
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
        async scan(...args) {
          const result = await worker.scan(...args);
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
