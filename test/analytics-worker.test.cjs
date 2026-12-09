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
