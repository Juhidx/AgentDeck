const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { lstat, mkdir, readdir, stat, utimes, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { publishActivityChange, SessionEventFallback, storeEvent } = require('../dist/runtime/event-store');
const { FileReadCache } = require('../dist/runtime/read-cache');
const { pruneStoredSessions, readStoredSessions } = require('../dist/runtime/session-store');
const { tempHome } = require('./helpers/activity.cjs');

test('Live session service handles both dismissal identities and leaves ambiguous workers unmerged', async t => {
  const { home } = await tempHome(t);
  const { LiveSessionService } = require('../dist/runtime/live');
  const id = 'aabbccddeeff0011';
  const nativeId = 'worker';
  const fleetId = `fleet:${id}`;
  const at = '2026-03-01T10:00:00.000Z';
  const later = '2026-03-01T11:00:00.000Z';
  let startedAt = at;
  const dismissals = new Map();
  const writes = [];
  const nativeEvent = {
    provider: 'codex', sessionId: nativeId, sourceEvent: 'UserPromptSubmit', kind: 'agent.active',
    occurredAt: at, relayJobId: id,
  };
  const nativeEvents = [nativeEvent];
  const service = new LiveSessionService(home, {
    async read() {
      return [{ ...nativeEvent, sessionId: fleetId, relayJobId: id, startedAt, status: 'active',
        last: { ...nativeEvent, sessionId: fleetId, occurredAt: startedAt }, source: 'fleet' }];
    },
  }, {
    async read(projected) {
      assert.deepEqual([...projected], nativeEvents.map(event => `codex:${event.sessionId}`));
      return [];
    },
  }, {
    async readStoredSessions(path) {
      assert.equal(path, home);
      return { events: nativeEvents, dismissalFor: row => dismissals.get(row.sessionId) };
    },
    async storeSessionDismissal(row, path) {
      assert.equal(path, home);
      dismissals.set(row.sessionId, { through: at, dismissedAt: at });
      writes.push(row.sessionId);
    },
    async clearSessionDismissal(row, dismissal, path) {
      assert.equal(path, home);
      assert.equal(dismissal, dismissals.get(row.sessionId));
      dismissals.delete(row.sessionId);
    },
    async publishActivityChange(path) {
      assert.equal(path, home);
      writes.push('published');
    },
  }, () => Date.parse(startedAt));
  const [worker] = await service.read();
  assert.equal(worker.sessionId, nativeId);
  assert.equal(worker.status, 'active');
  await service.dismiss(worker);
  assert.deepEqual(writes, [nativeId, fleetId, 'published']);
  assert.deepEqual(await service.read(), []);
  startedAt = later;
  assert.deepEqual((await service.read()).map(row => row.sessionId), [nativeId]);
  assert.equal(dismissals.size, 0);

  nativeEvents.push({ ...nativeEvent, sessionId: 'other-worker' });
  const ambiguous = await service.read();
  assert.deepEqual(ambiguous.map(row => row.sessionId).sort(), [fleetId, 'other-worker', nativeId].sort());
  assert.deepEqual(ambiguous.filter(row => row.relayJobId === id).map(row => row.sessionId), [fleetId]);
});

test('Live reuses its fallback scan while keeping legacy and interrupted raw events visible', async t => {
  const { home } = await tempHome(t);
  const { readSessions } = require('../dist/runtime/live');
  const events = join(home, 'events');
  const occurredAt = new Date().toISOString();
  const event = { provider: 'claude', sourceEvent: 'Stop', kind: 'agent.finished', occurredAt };
  await storeEvent({ ...event, sessionId: 'projected', projectLabel: 'Preserved project' }, home);
  await writeFile(join(events, `${randomUUID()}.json`), JSON.stringify({ ...event, sessionId: 'legacy' }));
  const pending = join(events, `${randomUUID()}.json`);
  await writeFile(pending, '{');

  const files = require('node:fs/promises');
  const realOpen = files.open;
  const rawReads = [];
  t.mock.method(files, 'open', (path, ...args) => {
    if (typeof path === 'string' && path.startsWith(events) && path.endsWith('.json')) rawReads.push(path);
    return realOpen(path, ...args);
  });
  const fallback = new SessionEventFallback(home);
  const read = () => readSessions(home, [], fallback);
  const before = await read();
  assert.deepEqual(before.map(row => row.sessionId).sort(), ['legacy', 'projected']);
  assert.equal(before.find(row => row.sessionId === 'projected').projectLabel, 'Preserved project');
  assert.equal(rawReads.length, 3);
  rawReads.length = 0;
  assert.deepEqual((await read()).map(row => row.sessionId).sort(), ['legacy', 'projected']);
  assert.deepEqual(rawReads, []);
  await writeFile(pending, JSON.stringify({ ...event, sessionId: 'interrupted' }));
  assert.deepEqual((await read()).map(row => row.sessionId).sort(), ['interrupted', 'legacy', 'projected']);
  assert.deepEqual(rawReads, [pending]);
});

test('Live rescans when the activity token changes without a new directory timestamp', async t => {
  const { home } = await tempHome(t);
  const events = join(home, 'events');
  await publishActivityChange(home);
  const firstStat = await lstat(events);
  t.mock.method(require('node:fs/promises'), 'lstat', path => path === events ? Promise.resolve(firstStat) : lstat(path));
  const fallback = new SessionEventFallback(home);
  assert.deepEqual(await fallback.read(new Set()), []);

  const raw = { provider: 'claude', sourceEvent: 'Stop', kind: 'agent.finished', occurredAt: new Date().toISOString(),
    sessionId: 'same-tick' };
  await writeFile(join(events, `${randomUUID()}.json`), JSON.stringify(raw));
  await publishActivityChange(home);
  assert.deepEqual(await fallback.read(new Set()), [raw]);
});

test('file read cache keeps the newer completed load when an older read finishes late', async t => {
  const { home } = await tempHome(t);
  const cache = new FileReadCache(2);
  const path = join(home, 'rollout.jsonl');
  const alias = process.platform === 'win32' ? path.toUpperCase() : path;
  let finishOld;
  const old = cache.read(path, () => new Promise(resolve => { finishOld = resolve; }), 'old');
  assert.equal(await cache.read(alias, async () => 'new reading', 'new'), 'new reading');
  finishOld('old reading');
  assert.equal(await old, 'old reading');
  assert.equal(await cache.read(path, () => assert.fail('The newer stamp should stay cached.'), 'new'), 'new reading');
});

test('session retention caps recent projections and removes old files', async t => {
  const { home } = await tempHome(t);
  const directory = join(home, 'sessions');
  await mkdir(directory);
  const now = new Date();
  const stale = new Date(now.getTime() - 8 * 24 * 60 * 60_000);
  const filenames = Array.from({ length: 1002 }, (_, index) => index.toString(16).padStart(64, '0') + '.json');
  for (let index = 0; index < filenames.length; index += 32) {
    await Promise.all(filenames.slice(index, index + 32).map(async (filename, offset) => {
      const path = join(directory, filename);
      await writeFile(path, JSON.stringify([{ provider: 'claude', sourceEvent: 'Stop', kind: 'agent.finished',
        occurredAt: now.toISOString(), sessionId: `session-${index + offset}` }]));
      if (index + offset <= 1) {
        const time = index + offset === 0 ? stale : new Date(now.getTime() - 60_000);
        await utimes(path, time, time);
      }
    }));
  }
  const { events } = await readStoredSessions(home);
  assert.equal(events.length, 1000);
  assert.ok(events.every(event => event.sessionId !== 'session-0' && event.sessionId !== 'session-1'));
  await pruneStoredSessions(home, now.getTime() - 7 * 24 * 60 * 60_000);
  assert.equal((await readdir(directory)).length, 1000);
  await assert.rejects(stat(join(directory, filenames[0])), { code: 'ENOENT' });
  await assert.rejects(stat(join(directory, filenames[1])), { code: 'ENOENT' });
});
