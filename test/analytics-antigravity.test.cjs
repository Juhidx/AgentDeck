const assert = require('node:assert/strict');
const { appendFile, mkdir, readFile, readdir, unlink, utimes, writeFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { AnalyticsIndexStore, AnalyticsStateStore, AnalyticsWorkerClient, AntigravityAnalyticsCollector,
  createUsageAnalyticsRegistry, LiteLlmPricingCache, PricingCatalog, PricingOverrides } = require('../dist/runtime/analytics');
const { readStoredSessions, storeSessionEvent } = require('../dist/runtime/session-store');
const { tempDirectory } = require('./helpers/fixture.cjs');

const now = Date.parse('2026-12-09T08:18:00Z');
const hour = '2026-12-09T08';

function step(index, model, input, cache, output, fields = {}) {
  return JSON.stringify({
    type: 'PLANNER_RESPONSE', step_index: index, created_at: new Date(now).toISOString(),
    model, usage: { input_tokens: input, cache_read_tokens: cache, output_tokens: output }, content: 'private-response',
    ...fields,
  }) + '\n';
}

function transcript(home, session) {
  return join(home, 'brain', session, '.system_generated', 'logs', 'transcript.jsonl');
}

async function writeTranscript(path, data) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

test('Antigravity indexes transcript roots, corrects steps and joins only stored Antigravity project labels', async t => {
  const root = await tempDirectory(t, 'AgentDeck Antigravity analytics ');
  const home = join(root, 'private-provider-home');
  const otherHome = join(root, 'private-other-home');
  const agentDeck = join(root, 'agentdeck');
  const directory = join(agentDeck, 'analytics');
  const primary = transcript(home, 'private-session');
  const copied = transcript(otherHome, 'private-session');
  const other = transcript(otherHome, 'private-other');
  const gemini = step(0, '  ', 10, 5, 2, { model_name: 'gemini-2.5-flash-tiered-high' });
  const claude = step(1, 'claude-sonnet-4-6-low', 3, 4, 1, {
    type: 'CHECKPOINT', created_at: '2026-12-09T08:20:00Z',
  });
  const unknown = step(0, '/private-model/path', 1, 0, 3);
  const structural = JSON.stringify({ type: 'CHECKPOINT', created_at: '2026-12-09T08:30:00Z', step_index: 2 }) + '\n';
  await writeTranscript(primary, gemini + claude + structural);
  await writeTranscript(copied, gemini);
  await writeTranscript(other, unknown + step(undefined, 'gemini-2.5-flash', 100, 0, 0));
  await writeFile(join(dirname(other), 'transcript_full.jsonl'), step(1, 'gemini-2.5-flash', 100, 0, 0));
  const copiedStamp = new Date(Date.now() - 60_000);
  await utimes(copied, copiedStamp, copiedStamp);
  const hook = {
    provider: 'antigravity', kind: 'agent.active', sourceEvent: 'PreInvocation', occurredAt: new Date().toISOString(),
    sessionId: 'private-session', projectLabel: 'Sample Workspace',
  };
  await storeSessionEvent(hook, agentDeck);
  await storeSessionEvent({ ...hook, provider: 'codex', sessionId: 'private-other', projectLabel: 'Wrong Provider' }, agentDeck);
  const state = new AnalyticsStateStore(directory);
  const worker = new AnalyticsWorkerClient();
  const reads = [];
  let time = now;
  const collect = () => new AntigravityAnalyticsCollector({
    homes: () => [home, otherHome, home], state, store: new AnalyticsIndexStore(directory), clock: () => time++,
    readSessions: () => readStoredSessions(agentDeck),
    createPricing: json => new PricingCatalog(new PricingOverrides(json), new LiteLlmPricingCache(directory)),
    worker: {
      async scan(request, ...args) {
        const result = await worker.scan(request, ...args);
        assert.doesNotMatch(JSON.stringify(result), /private-/);
        reads.push(result.bytesRead);
        return result;
      },
    },
  }).refresh({ signal: new AbortController().signal, reportProgress() {} });
  assert.ok(createUsageAnalyticsRegistry().get('antigravity') instanceof AntigravityAnalyticsCollector);
  const initial = await collect();
  const bucket = initial.buckets[hour];
  assert.deepEqual([bucket.inputTokens, bucket.cacheReadTokens, bucket.outputTokens, bucket.totalTokens], [14, 9, 6, 29]);
  assert.equal(bucket.turns, 3);
  assert.equal(bucket.sessions, 2);
  assert.equal(initial.sessionRows.length, 2);
  assert.deepEqual(initial.sessionRows.map(row => row.checkpoints).sort(), [0, 2]);
  assert.equal(initial.apiEquivalentCost.pricedTokens, 25);
  assert.equal(bucket.byModel['gemini-2.5-flash'].effort, 'high');
  assert.equal(bucket.byModel['claude-sonnet-4-6'].effort, 'low');
  assert.equal(initial.antigravityPoolUsage.gemini[hour].totalTokens, 17);
  assert.equal(initial.antigravityPoolUsage['claude-gpt'][hour].totalTokens, 8);
  assert.deepEqual(Object.values(bucket.byProjectHandle).map(row => [row.label, row.tokens]).sort(),
    [['Sample Workspace', 25], ['Unattributed', 4]]);
  const indexes = (await readdir(directory)).filter(name => /^antigravity-.*\.index\.json$/.test(name));
  assert.equal(indexes.length, 2);
  for (const name of indexes) assert.doesNotMatch(await readFile(join(directory, name), 'utf8'), /private-|Sample Workspace/);
  assert.deepEqual(await collect(), initial);
  assert.deepEqual(reads.slice(-2), [0, 0]);

  const correction = step(0, 'gemini-2.5-flash-tiered', 1, 2, 1, { created_at: '2026-12-09T09:30:00Z' });
  await appendFile(primary, correction);
  const updated = await collect();
  assert.equal(updated.buckets[hour].totalTokens, 12);
  assert.equal(updated.buckets['2026-12-09T09'].totalTokens, 4);
  assert.deepEqual(reads.slice(-2), [Buffer.byteLength(correction), 0]);
  await unlink(primary);
  const removed = await collect();
  assert.equal(removed.buckets[hour].totalTokens, 21);
  assert.equal(removed.buckets['2026-12-09T09'], undefined);
  assert.equal(reads.at(-1), 0);

  const long = transcript(home, 'private-long-session');
  await writeTranscript(long, Array.from({ length: 721 }, (_, index) => step(index, 'gemini-2.5-flash', 1, 0, 0, {
    created_at: new Date(Date.UTC(2026, 8, 1, index)).toISOString(),
  })).join(''));
  const compacted = await collect();
  assert.equal(compacted.buckets['2026-09-01'].totalTokens, 24);
  assert.equal(compacted.buckets['2026-09-01T00'], undefined);
  assert.equal(compacted.apiEquivalentCost.totalTokens, 742);
  assert.deepEqual(await collect(), compacted);
  assert.deepEqual(reads.slice(-2), [0, 0]);
});
