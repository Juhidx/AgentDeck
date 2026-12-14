const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { basename, dirname, join } = require('node:path');
const { test } = require('node:test');
const { recentEvents } = require('../dist/runtime/event-store');
const { workspace, temporaryHomes, run, success } = require('./helpers/hooks.cjs');

test('bounded reads fill short reads, enforce slice limits and reject non-regular paths', async t => {
  const { home } = await temporaryHomes(t);
  const { readBoundedFile } = require('../dist/runtime/files');
  const path = join(home, 'reading');
  await fs.writeFile(path, '0123456789');
  const open = fs.open;
  const attempts = [];
  t.mock.method(fs, 'open', async (...args) => {
    const file = await open(...args);
    const read = file.read.bind(file);
    file.read = (buffer, offset, length, position) => {
      attempts.push(position);
      return read(buffer, offset, Math.min(2, length), position);
    };
    return file;
  });
  assert.equal((await readBoundedFile(path, { maxBytes: 5 })).bytes.toString(), '01234');
  assert.equal((await readBoundedFile(path, { maxBytes: 4, offset: 1 })).bytes.toString(), '1234');
  const tail = await readBoundedFile(path, { maxBytes: 5, tail: true, stable: true });
  assert.equal(tail.bytes.toString(), '56789');
  assert.equal(tail.offset, 5);
  assert.deepEqual(attempts, [0, 2, 4, 1, 3, 5, 7, 9]);
  await assert.rejects(readBoundedFile(path, { maxBytes: 5, whole: true }), /exceeds/);
  const linked = join(home, 'linked');
  if (process.platform === 'win32') {
    await fs.symlink(join(home, 'claude home'), linked, 'junction');
  } else {
    await fs.symlink(path, linked);
    const fifo = join(home, 'fifo');
    const created = spawnSync('mkfifo', [fifo]);
    assert.ifError(created.error);
    assert.equal(created.status, 0, created.stderr?.toString());
    await assert.rejects(readBoundedFile(fifo, { maxBytes: 5 }), /regular file/);
  }
  await assert.rejects(readBoundedFile(linked, { maxBytes: 5 }), /regular file/);
});

test('a crashed owner can be recovered and a live owner retains its lock', async t => {
  const { env } = await temporaryHomes(t);
  const path = join(env.CLAUDE_CONFIG_DIR, 'settings.json.agentdeck.lock');
  const locks = join(workspace, 'dist', 'runtime', 'locks.js');
  const child = spawnSync(process.execPath, ['-e', 'require(process.argv[1]).withFileLock(process.argv[2], () => process.exit(0))', locks, path], {
    env, encoding: 'utf8', timeout: 8000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal((await fs.readdir(path)).length, 1);
  success(run(env, 'runtime', 'install'));
  success(run(env, 'hooks', 'apply', 'claude'));
  await assert.rejects(fs.stat(path), { code: 'ENOENT' });
  await fs.writeFile(path, String(child.pid));
  success(run(env, 'hooks', 'apply', 'claude'));
  await assert.rejects(fs.stat(path), { code: 'ENOENT' });

  const { withFileLock } = require(locks);
  await withFileLock(path, async () => {
    assert.match(run(env, 'hooks', 'apply', 'claude').stderr, /holds/);
    assert.equal((await fs.readdir(path)).length, 1);
  });
});

test('lock publish retry exhaustion reports LockBusyError and removes the staged owner', async t => {
  const { home } = await temporaryHomes(t);
  const { LockBusyError, withFileLock } = require('../dist/runtime/locks');
  const path = join(home, 'contended.lock');
  const publish = t.mock.method(fs, 'rename', async () => {
    throw Object.assign(new Error('lock publication blocked'), { code: 'EPERM' });
  });
  await assert.rejects(withFileLock(path, () => assert.fail('Unexpected lock acquisition')), LockBusyError);
  assert.equal(publish.mock.callCount(), 3);
  assert.deepEqual((await fs.readdir(home)).sort(), ['claude home', 'codex home']);
});

test('a changing legacy lock stays in place and never reaches publication', async t => {
  const { home } = await temporaryHomes(t);
  const { lockIsHeld } = require('../dist/runtime/locks');
  const path = join(home, 'legacy.lock');
  await fs.writeFile(path, '');
  const older = new Date(Date.now() - 120_000);
  await fs.utimes(path, older, older);
  const readFile = fs.readFile;
  t.mock.method(fs, 'readFile', async (...args) => {
    const snapshot = await readFile(...args);
    if (args[0] === path && snapshot === '') await fs.writeFile(path, String(process.pid));
    return snapshot;
  });
  assert.equal(await lockIsHeld(path), true);
  assert.equal(await readFile(path, 'utf8'), String(process.pid));
});

test('contended writers can wait for ownership without entering concurrently', async t => {
  const { home } = await temporaryHomes(t);
  const { LockBusyError, withFileLock } = require('../dist/runtime/locks');
  const path = join(home, 'writer.lock');
  let release;
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const owner = withFileLock(path, async () => {
    entered();
    await blocked;
  });
  await ready;
  let observed;
  const waiterObservedLock = new Promise(resolve => { observed = resolve; });
  let waiter;
  try {
    await assert.rejects(withFileLock(path, () => assert.fail('Unexpected lock acquisition')), LockBusyError);
    const readdir = fs.readdir;
    t.mock.method(fs, 'readdir', async (target, ...args) => {
      const entries = await readdir(target, ...args);
      if (target === path) observed();
      return entries;
    });
    waiter = withFileLock(path, () => 'committed', { retries: 12, baseDelayMs: 5, maxDelayMs: 20 });
    await Promise.race([waiterObservedLock, waiter]);
  } finally {
    release();
    await owner;
  }
  assert.equal(await waiter, 'committed');
});

test('lock backoff applies jitter and caps its final wait at the monotonic deadline', async t => {
  const { home } = await temporaryHomes(t);
  const { FileLockService, LockBusyError } = require('../dist/runtime/locks');
  const path = join(home, 'writer.lock');
  await fs.writeFile(path, String(process.pid));
  let elapsed = 0;
  const delays = [];
  const locks = new FileLockService({
    monotonicNow: () => elapsed,
    random: () => 0.5,
    wait: async delay => {
      delays.push(delay);
      elapsed += delay;
    },
    processStatus: () => 'running',
  });
  await assert.rejects(locks.withFileLock(path, () => assert.fail('Unexpected lock acquisition'), {
    waitMs: 42, baseDelayMs: 10, maxDelayMs: 20, jitterMs: 10,
  }), LockBusyError);
  assert.deepEqual(delays, [15, 25, 2]);
  assert.equal(await fs.readFile(path, 'utf8'), String(process.pid));
});

test('Windows recovery treats a transient stat failure as lock contention', { skip: process.platform !== 'win32' }, async t => {
  const { home } = await temporaryHomes(t);
  const { LockBusyError, withFileLock } = require('../dist/runtime/locks');
  const path = join(home, 'writer.lock');
  const lstat = fs.lstat;
  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    const mock = t.mock.method(fs, 'lstat', (target, ...args) => {
      if (target === path) throw Object.assign(new Error('Fixture lock in use'), { code });
      return lstat(target, ...args);
    });
    await assert.rejects(withFileLock(path, () => assert.fail('Unexpected lock acquisition')), LockBusyError);
    mock.mock.restore();
  }
});

test('legacy recovery treats directory replacement reported as EPERM as contention', async t => {
  const { home } = await temporaryHomes(t);
  const { lockIsHeld } = require('../dist/runtime/locks');
  const path = join(home, 'legacy.lock');
  await fs.writeFile(path, '');
  const older = new Date(Date.now() - 120_000);
  await fs.utimes(path, older, older);
  const unlink = fs.unlink;
  t.mock.method(fs, 'unlink', async target => {
    if (target !== path) return unlink(target);
    await unlink(path);
    await fs.mkdir(path);
    throw Object.assign(new Error('Cannot unlink the successor directory'), { code: 'EPERM' });
  });
  assert.equal(await lockIsHeld(path), true);
  assert.equal((await fs.lstat(path)).isDirectory(), true);
});

test('leader recovery checks stale owners, preserves newer heartbeats, and sweeps old stages', async t => {
  const { home } = await temporaryHomes(t);
  const { FileLockService } = require('../dist/runtime/locks');
  const path = join(home, 'leader.lock');
  const stage = await fs.mkdtemp(join(home, '.agentdeck-lock-'));
  const owner = join(path, `${process.pid}-00000000-0000-4000-8000-000000000000`);
  const stagedOwner = join(stage, `${process.pid}-00000000-0000-4000-8000-000000000001`);
  const heartbeat = join(owner, 'heartbeat');
  await Promise.all([fs.mkdir(owner, { recursive: true }), fs.mkdir(stagedOwner)]);
  await fs.writeFile(heartbeat, '');
  const now = new Date('2026-03-01T12:00:00Z');
  const older = new Date(now.valueOf() - 2 * 60 * 60 * 1000);
  let probeResult = older.valueOf() - 5000;
  let probes = 0;
  let refreshDuringProbe;
  const locks = new FileLockService({
    wallNow: () => now.valueOf(),
    processStatus: () => 'running',
    processStartedAt: async pid => {
      assert.equal(pid, process.pid);
      probes++;
      if (refreshDuringProbe) await fs.utimes(refreshDuringProbe, now, now);
      return probeResult;
    },
  });
  await Promise.all([path, stage].map(target => fs.utimes(target, older, older)));
  await fs.utimes(heartbeat, now, now);
  assert.equal(await locks.lockIsHeld(path, true), true);
  assert.equal(probes, 0);
  await fs.utimes(heartbeat, older, older);
  assert.equal(await locks.lockIsHeld(path, true), true);
  assert.equal(probes, 1);
  probeResult = older.valueOf() + 5000;
  assert.equal(await locks.withFileLock(path, () => 'recovered', { verifyOwnerIdentity: true, sweepStaging: true }), 'recovered');
  await assert.rejects(fs.lstat(stage), { code: 'ENOENT' });
  assert.equal(probes, 2);

  probeResult = undefined;
  await locks.withFileLock(path, async renew => {
    const [active] = await fs.readdir(path);
    const activeHeartbeat = join(path, active, 'heartbeat');
    await Promise.all([path, activeHeartbeat].map(target => fs.utimes(target, older, older)));
    await renew();
    assert.equal(await locks.lockIsHeld(path, true), true);
    assert.equal(probes, 2);
    await fs.utimes(activeHeartbeat, older, older);
    refreshDuringProbe = activeHeartbeat;
    assert.equal(await locks.lockIsHeld(path, true), true);
    refreshDuringProbe = undefined;
    await fs.utimes(activeHeartbeat, older, older);
    assert.equal(await locks.lockIsHeld(path, true), false);
    await assert.rejects(renew(), { code: 'ENOENT' });
  }, { lease: true });
  assert.equal(probes, 4);
});

test('Windows lock cleanup retries the owner and tolerates a busy empty lock directory', {
  skip: process.platform !== 'win32',
}, async t => {
  const { home } = await temporaryHomes(t);
  const { withFileLock } = require('../dist/runtime/locks');
  const lock = join(home, 'cleanup.lock');
  const remove = fs.rmdir;
  let ownerFailures = 0;
  const mock = t.mock.method(fs, 'rmdir', async path => {
    if (path === lock || (path.startsWith(lock + '\\') && ownerFailures++ === 0)) {
      throw Object.assign(new Error('Fixture lock in use'), { code: 'EBUSY' });
    }
    return remove(path);
  });
  assert.equal(await withFileLock(lock, () => 'committed'), 'committed');
  assert.deepEqual(await fs.readdir(lock), []);
  mock.mock.restore();
  assert.equal(await withFileLock(lock, () => 'recovered'), 'recovered');
});

test('Windows retries transient rename failures and rechecks concurrent changes', { skip: process.platform !== 'win32' }, async t => {
  const { home } = await temporaryHomes(t);
  const { writeAtomically } = require('../dist/runtime/files');
  const target = join(home, 'target');
  await fs.writeFile(target, 'old');
  const realRename = fs.rename;
  let remaining = 2;
  let confirmations = 0;
  const rename = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === target && remaining-- > 0) throw Object.assign(new Error('transient lock'), { code: 'EBUSY' });
    return realRename(from, to);
  });
  await writeAtomically(target, 'new', { beforePublish: async () => { confirmations++; } });
  assert.equal(confirmations, 3);
  assert.equal(await fs.readFile(target, 'utf8'), 'new');
  rename.mock.restore();
});

test('CLI reports a filesystem error code without exposing filesystem details', async t => {
  const { env } = await temporaryHomes(t);
  await fs.writeFile(env.AGENTDECK_HOME, 'fixture file');
  const result = run(env, 'runtime', 'install');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\((?:ENOTDIR|EEXIST|ENOENT)\)/);
  assert.doesNotMatch(result.stderr, /runtime home/);
});

test('event retention prunes old and excess records and recent reads skip corrupt or vanished files', async t => {
  const { env } = await temporaryHomes(t);
  const directory = join(env.AGENTDECK_HOME, 'events');
  await fs.mkdir(directory, { recursive: true });
  const now = Date.now();
  const file = index => join(directory, `${index.toString(16).padStart(64, '0')}.json`);
  for (let start = 0; start < 1005; start += 32) {
    await Promise.all(Array.from({ length: Math.min(32, 1005 - start) }, async (_, offset) => {
      const index = start + offset;
      const date = new Date(now - (1005 - index) * 1000);
      const record = { provider: 'codex', sourceEvent: 'Stop', kind: 'agent.finished',
        sessionId: `fixture-${index}`, occurredAt: date.toISOString() };
      await fs.writeFile(file(index), index === 1004 ? '{' : JSON.stringify(record));
      await fs.utimes(file(index), date, date);
    }));
  }
  const old = new Date(now - 8 * 24 * 60 * 60 * 1000);
  await fs.utimes(file(0), old, old);
  const { dismissSession } = require('../dist/runtime/live');
  const open = fs.open;
  const staged = [];
  t.mock.method(fs, 'open', (path, ...args) => {
    if (/^\.agentdeck-.*\.tmp$/.test(basename(path))) staged.push(dirname(path));
    return open(path, ...args);
  });

  let reads = 0;
  const realRead = fs.readFile;
  const reader = t.mock.method(fs, 'readFile', async (path, ...args) => {
    if (String(path).endsWith('.json')) reads++;
    if (path === file(1003)) await fs.unlink(path);
    return realRead(path, ...args);
  });
  const recent = await recentEvents(env.AGENTDECK_HOME);
  reader.mock.restore();
  assert.equal(recent.length, 50);
  assert.equal(recent[0].sessionId, 'fixture-1002');
  assert.equal(reads, 52);
  assert.ok((await fs.readdir(directory)).filter(name => name.endsWith('.json')).length <= 1000);
  await assert.rejects(fs.stat(file(0)), { code: 'ENOENT' });
  await assert.rejects(fs.stat(file(1)), { code: 'ENOENT' });
  const tempDir = join(env.AGENTDECK_HOME, '.tmp');
  assert.deepEqual(staged, [tempDir]);
  await dismissSession({ provider: 'codex', sessionId: recent[0].sessionId, last: recent[0] }, env.AGENTDECK_HOME);
  assert.equal(staged.at(-1), tempDir);
  assert.ok(!staged.includes(directory));
});
