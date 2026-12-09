const assert = require('node:assert/strict');
const { appendFile, mkdir, symlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { AnalyticsIndexStore, AnalyticsStateStore, AnalyticsWorkerClient } = require('../dist/runtime/analytics');
const { tempDirectory } = require('./helpers/fixture.cjs');

async function fixture(t) {
  const temp = await tempDirectory(t, 'AgentDeck worker ');
  const root = join(temp, 'session logs');
  const stateDir = join(temp, 'analytics');
  const state = new AnalyticsStateStore(stateDir);
  const target = { provider: 'codex', homeHash: await state.handle('home', root) };
  const path = join(root, 'session.jsonl');
  const handle = await state.handle('file', 'session.jsonl');
  await mkdir(root);
  return { temp, root, path, handle, target, candidate: { relativePath: 'session.jsonl', handle },
    index: new AnalyticsIndexStore(stateDir), client: new AnalyticsWorkerClient() };
}

test('worker resumes complete lines and reports a warm pass without reading the body', async t => {
  const { root, path, handle, candidate, client } = await fixture(t);
  const content = '{"prompt":"fixture private"}\n{"message":"second"}';
  const progress = [];
  await writeFile(path, content);
  const request = { root, files: [candidate], previous: {} };
  const first = await client.scan(request, undefined, update => progress.push(update));
  assert.equal(first.files[handle].completeLines, 1);
  assert.equal(first.bytesRead, Buffer.byteLength(content));
  assert.equal(first.files[handle].cursor.byteOffset, Buffer.byteLength(content.split('\n')[0]) + 1);
  assert.equal(progress[0].state, 'indexing');
  assert.equal(progress.at(-1).state, 'complete');
  assert.equal(progress.at(-1).bytesRead, first.bytesRead);
  assert.equal(JSON.stringify(first).includes('fixture private'), false);
  assert.equal(JSON.stringify(first).includes('session.jsonl'), false);

  await appendFile(path, '\n');
  const second = await client.scan({ ...request, previous: { [handle]: first.files[handle].cursor } });
  assert.equal(second.files[handle].completeLines, 1);
  assert.equal(second.files[handle].reset, false);
  assert.equal(second.bytesRead, Buffer.byteLength('{"message":"second"}\n'));

  const third = await client.scan({ ...request, previous: { [handle]: second.files[handle].cursor } });
  assert.equal(third.bytesRead, 0);
  assert.equal(third.files[handle].completeLines, 0);
  await writeFile(path, '{}\n');
  const fourth = await client.scan({ ...request, previous: { [handle]: second.files[handle].cursor } });
  assert.equal(fourth.files[handle].reset, true);
  assert.equal(fourth.files[handle].cursor.byteOffset, 3);
});

test('Codex worker projects per-request usage and resumes replay detection across passes', async t => {
  const { root, path, handle, candidate, client } = await fixture(t);
  const timestamp = '2026-12-09T08:15:00Z';
  const row = (type, payload) => JSON.stringify({ type, timestamp, payload }) + '\n';
  const count = (last, total, turnId = 'private-turn') => row('event_msg', { type: 'token_count', turn_id: turnId,
    info: { last_token_usage: last, total_token_usage: total, model_context_window: 999_999 } });
  const last = { input_tokens: 90, cached_input_tokens: 20, output_tokens: 12, reasoning_output_tokens: 33,
    total_tokens: 888_888 };
  const total = { input_tokens: 900, cached_input_tokens: 200, output_tokens: 120 };
  const firstUsage = count(last, total);
  await writeFile(path,
    row('turn_context', { model: 'gpt-5.3-codex', effort: 'high', turn_id: 'private-turn' }) +
    row('event_msg', { type: 'user_message', message: 'private transcript content' }) +
    count({ total_tokens: 999_999 }, total) + firstUsage + firstUsage);
  const request = { root, files: [candidate], previous: {}, codex: { previous: {} } };
  const first = (await client.scan(request)).files[handle];
  assert.deepEqual(first.codex.records, [{ kind: 'usage', observedAt: '2026-12-09T08:15:00.000Z', model: 'gpt-5.3-codex', effort: 'high',
    inputTokens: 90, freshInputTokens: 70, cacheReadTokens: 20, outputTokens: 12, reasoningTokens: 12, startsTurn: true }]);
  assert.doesNotMatch(JSON.stringify(first), /private-turn|private transcript|888888|999999/);

  const newer = count({ ...last, cached_input_tokens: 200 }, { ...total, input_tokens: 990 }, 'different-turn');
  await appendFile(path, firstUsage + newer.slice(0, -1));
  const resumed = file => ({ ...request, previous: { [handle]: file.cursor }, codex: { previous: { [handle]: file.codex.state } } });
  const second = (await client.scan(resumed(first))).files[handle];
  assert.deepEqual(second.codex.records, []);
  await appendFile(path, '\n');
  const third = (await client.scan(resumed(second))).files[handle];
  assert.equal(third.codex.records.length, 1);
  assert.equal(third.codex.records[0].model, undefined);
  assert.equal(third.codex.records[0].cacheReadTokens, 90);
  assert.equal(third.codex.records[0].freshInputTokens, 0);
  const warm = await client.scan(resumed(third));
  assert.equal(warm.bytesRead, 0);
  assert.deepEqual(warm.files[handle].codex.records, []);
});

test('Codex worker drains an oversized JSONL record across byte budgets and reads the next record', async t => {
  const { root, path, handle, candidate, client } = await fixture(t);
  const budget = 1024 * 1024 + 128;
  const huge = JSON.stringify({ type: 'event_msg', payload: { message: 'a'.repeat(budget + 256) } });
  const usage = JSON.stringify({ type: 'event_msg', timestamp: '2026-12-09T08:15:00Z', payload: {
    type: 'token_count', info: { last_token_usage: { input_tokens: 20, output_tokens: 2 } },
  } });
  await writeFile(path, `${huge}\n${usage}\n`);
  const request = { root, files: [candidate], codex: { previous: {}, verifyCopies: true }, previous: {}, maxBytes: budget };
  const first = await client.scan(request);
  assert.equal(first.budgetExhausted, true);
  const file = first.files[handle];
  assert.equal(file.cursor.discardingLine, true);
  assert.equal(file.cursor.byteOffset, budget);
  assert.equal(file.cursor.content.digest, undefined);
  const second = await client.scan({ ...request, previous: { [handle]: file.cursor } });
  assert.equal(second.budgetExhausted, false);
  assert.equal(second.files[handle].cursor.discardingLine, undefined);
  assert.equal(second.files[handle].codex.records[0].inputTokens, 20);
  const uninterrupted = await client.scan({ ...request, maxBytes: 2 * budget });
  assert.match(second.files[handle].cursor.content.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(second.files[handle].cursor.content, uninterrupted.files[handle].cursor.content);
});

test('worker rejects traversal and skips symlinked descendants', async t => {
  const { temp, root, handle, client } = await fixture(t);
  const outside = join(temp, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'secret.jsonl'), '{"secret":"never read"}\n');
  const scan = relativePath => client.scan({ root, files: [{ relativePath, handle }], previous: {} });
  await assert.rejects(scan('../outside/secret.jsonl'), /indexing pass failed/);
  await symlink(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await scan('linked/secret.jsonl');
  assert.equal(result.bytesRead, 0);
  assert.deepEqual(result.files, {});
  if (process.platform !== 'win32') {
    await symlink('loop', join(root, 'loop'), 'dir');
    assert.deepEqual((await scan('loop/session.jsonl')).files, {});
  }
});

test('worker cancellation and byte-budget exhaustion preserve the prior atomic index', async t => {
  const { root, path, target, handle, candidate, index, client } = await fixture(t);
  await writeFile(path, '{}\n'.repeat(100_000));
  const previous = { ...target, schemaVersion: 1, updatedAt: '2026-12-09T01:00:00Z', files: {} };
  await index.update(target, async () => previous);
  const request = { root, files: [candidate], previous: {} };
  let progressCalls = 0;
  await assert.rejects(client.scan(request, undefined, () => {
    progressCalls++;
    throw new Error('Fixture callback failed.');
  }), /Fixture callback failed/);
  assert.equal(progressCalls, 1);
  const budgeted = await client.scan({ ...request, maxBytes: 4 });
  assert.equal(budgeted.bytesRead, 4);
  assert.equal(budgeted.budgetExhausted, true);
  assert.equal(budgeted.files[handle].cursor.byteOffset, 3);

  const abort = new AbortController();
  await assert.rejects(index.update(target, async () => {
    await client.scan(request, abort.signal, progress => {
      if (progress.state === 'indexing') abort.abort();
    });
    throw new Error('Cancelled scan returned a result.');
  }, abort.signal), { name: 'AbortError' });
  assert.deepEqual(await index.read(target), previous);
  const recovered = await index.update(target, async current => {
    const { files } = await client.scan(request);
    assert.equal(files[handle].completeLines, 100_000);
    return {
      ...current,
      files: { [handle]: { ...files[handle].cursor, bucketGranularity: 'utc-hour', buckets: {} } },
    };
  });
  assert.equal(recovered.files[handle].byteOffset, 300_000);
  assert.deepEqual(await index.read(target), recovered);
});
