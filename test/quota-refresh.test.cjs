const assert = require('node:assert/strict');
const { setImmediate } = require('node:timers/promises');
const { test } = require('node:test');
const { QuotaRefreshScheduler } = require('../dist/extension/quota-refresh');

const settings = { activeIntervalMs: 60_000, pauseWhenUnfocused: true };
const emptyProfiles = {
  codex: { provider: 'codex', status: 'no-data' }, claude: { provider: 'claude', status: 'no-data' },
  copilot: { provider: 'copilot', status: 'auth-required' },
  antigravity: { provider: 'antigravity', status: 'unavailable' },
};
const empty = { profiles: emptyProfiles, accounts: [] };

function fakeClock() {
  let time = Date.UTC(2026, 11, 1, 8);
  let id = 0;
  const pending = new Map();
  return {
    now: () => time,
    set(callback, delay) {
      pending.set(++id, { callback, due: time + delay });
      return id;
    },
    clear: timer => pending.delete(timer),
    async advance(ms) {
      time += ms;
      const due = [...pending].filter(([, entry]) => entry.due <= time);
      for (const [timer, entry] of due) {
        if (pending.delete(timer)) entry.callback();
      }
      await setImmediate();
    },
  };
}

test('one refresh loop pauses on blur, refreshes on focus and honors cadence changes', async () => {
  const clock = fakeClock();
  const calls = [];
  const scheduler = new QuotaRefreshScheduler(async force => { calls.push(force); return empty; }, settings, true, clock);
  await scheduler.refresh(false);
  scheduler.setFocus(false);
  await clock.advance(120_000);
  assert.deepEqual(calls, [false]);
  await scheduler.refresh();
  assert.deepEqual(calls, [false, true]);
  scheduler.setFocus(true);
  await clock.advance(0);
  assert.deepEqual(calls, [false, true, false]);
  scheduler.configure({ ...settings, activeIntervalMs: 30_000 });
  await clock.advance(29_999);
  assert.equal(calls.length, 3);
  await clock.advance(1);
  assert.deepEqual(calls, [false, true, false, false]);
  scheduler.dispose();
  await clock.advance(120_000);
  assert.equal(calls.length, 4);
});

test('a live saved account reset triggers refresh and backoff while cached-only cards are ignored', async () => {
  const clock = fakeClock();
  const calls = [];
  const reset = clock.now() + 10_000;
  const quota = (provider, deadline) => ({ provider, status: 'available', observedAt: new Date(clock.now()).toISOString(), windows: [
    { kind: 'primary', usedPercent: 42, durationMinutes: 300, resetsAt: new Date(deadline).toISOString() },
  ] });
  const scheduler = new QuotaRefreshScheduler(async force => {
    calls.push(force);
    return {
      profiles: { ...emptyProfiles, codex: quota('codex', reset + 3600_000), copilot: quota('copilot', reset + 3600_000) },
      accounts: [
        { ...quota('claude', reset - 60_000), source: 'cached-inactive' },
        { ...quota('antigravity', calls.length < 4 ? reset : reset + 3600_000), source: 'local-hub' },
      ],
    };
  }, settings, true, clock);
  await scheduler.refresh(false);
  await clock.advance(10_000);
  assert.deepEqual(calls, [false, true]);
  await clock.advance(15_000);
  assert.deepEqual(calls, [false, true, true]);
  await clock.advance(29_999);
  assert.equal(calls.length, 3);
  await clock.advance(1);
  assert.equal(calls.length, 4);
  await clock.advance(60_000);
  assert.deepEqual(calls, [false, true, true, true, false]);
  scheduler.dispose();
});

test('a failed reset refresh backs off and retries until a new window arrives', async () => {
  const clock = fakeClock();
  const calls = [];
  const failures = [];
  const reset = clock.now() + 10_000;
  const scheduler = new QuotaRefreshScheduler(async force => {
    calls.push(force);
    if (calls.length === 2 || calls.length === 3) throw new Error('Temporary quota refresh failure');
    const deadline = calls.length === 1 ? reset : reset + 3600_000;
    return { ...empty, profiles: { ...emptyProfiles, codex: {
      provider: 'codex', status: 'available', observedAt: new Date(clock.now()).toISOString(),
      windows: [{ kind: 'primary', usedPercent: 42, durationMinutes: 300, resetsAt: new Date(deadline).toISOString() }],
    } } };
  }, settings, true, clock, error => failures.push(error.message));
  await scheduler.refresh(false);
  await clock.advance(10_000);
  assert.deepEqual(calls, [false, true]);
  await clock.advance(14_999);
  assert.equal(calls.length, 2);
  await clock.advance(1);
  assert.deepEqual(calls, [false, true, true]);
  await clock.advance(29_999);
  assert.equal(calls.length, 3);
  await clock.advance(1);
  assert.deepEqual(calls, [false, true, true, true]);
  await clock.advance(60_000);
  assert.deepEqual(calls, [false, true, true, true, false]);
  assert.deepEqual(failures, ['Temporary quota refresh failure', 'Temporary quota refresh failure']);
  scheduler.dispose();
  await clock.advance(120_000);
  assert.equal(calls.length, 5);
});

test('simultaneous refresh callers share the collection promise', async () => {
  const clock = fakeClock();
  let finish;
  let count = 0;
  const scheduler = new QuotaRefreshScheduler(() => {
    count++;
    return new Promise(resolve => { finish = resolve; });
  }, settings, true, clock);
  const first = scheduler.refresh(false);
  const second = scheduler.refresh(false);
  assert.equal(first, second);
  assert.equal(count, 1);
  finish(empty);
  assert.equal(await first, empty);
  scheduler.dispose();
});

test('a manual refresh queues one forced collection behind an in-flight cached refresh', async () => {
  const clock = fakeClock();
  const calls = [];
  let finishCached;
  const fresh = { ...empty, accounts: [] };
  const scheduler = new QuotaRefreshScheduler(force => {
    calls.push(force);
    if (force) return Promise.resolve(fresh);
    return new Promise(resolve => { finishCached = resolve; });
  }, settings, true, clock);
  const cached = scheduler.refresh(false);
  const forced = scheduler.refresh();
  assert.equal(scheduler.refresh(), forced);
  assert.deepEqual(calls, [false]);
  finishCached(empty);
  assert.equal(await cached, empty);
  assert.equal(await forced, fresh);
  assert.deepEqual(calls, [false, true]);
  scheduler.dispose();
});

test('manual refresh after a settings change waits for the new provider configuration', async () => {
  const calls = [];
  let release;
  const updated = { ...empty, accounts: [{ provider: 'codex', windows: [], accountId: 'acct_enabled' }] };
  const scheduler = new QuotaRefreshScheduler(force => {
    calls.push(force);
    if (calls.length > 1) return Promise.resolve(updated);
    return new Promise(resolve => { release = resolve; });
  }, settings, true, fakeClock());
  const old = scheduler.refresh();
  const changed = scheduler.refreshAfterCurrent();
  const again = scheduler.refreshAfterCurrent();
  const manual = scheduler.refresh();
  assert.notEqual(manual, old);
  release(empty);
  assert.equal(await manual, updated);
  await Promise.all([changed, again]);
  assert.deepEqual(calls, [true, true]);
  scheduler.dispose();
});

test('card refreshes share the collection queue, coalesce by target, and keep the full refresh cadence', async () => {
  const clock = fakeClock();
  const calls = [];
  let finishFull;
  const scheduler = new QuotaRefreshScheduler(() => {
    calls.push('all');
    if (calls.length > 1) return Promise.resolve(empty);
    return new Promise(resolve => { finishFull = resolve; });
  }, settings, true, clock);
  const all = scheduler.refresh(false);
  const account = { provider: 'codex', accountId: 'acct_fixture' };
  const provider = { provider: 'claude' };
  const scoped = scheduler.refreshTarget(account, async () => { calls.push('account'); return empty; });
  assert.equal(scheduler.refreshTarget(account, async () => { assert.fail('Duplicate collection'); }), scoped);
  const other = scheduler.refreshTarget(provider, async () => { calls.push('provider'); return empty; });
  assert.deepEqual(calls, ['all']);
  finishFull(empty);
  await Promise.all([all, scoped, other]);
  assert.deepEqual(calls, ['all', 'account', 'provider']);
  await clock.advance(30_000);
  await scheduler.refreshTarget(account, async () => { calls.push('another account read'); return empty; });
  await clock.advance(30_000);
  assert.deepEqual(calls, ['all', 'account', 'provider', 'another account read', 'all']);
  scheduler.dispose();
});
