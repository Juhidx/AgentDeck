const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { mkdir, readFile, stat, writeFile } = fs;

const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { setTimeout } = require('node:timers/promises');
const { alertText } = require('../dist/shared/alerts');
const { readAlerts, updateAlertSettings } = require('../dist/runtime/alerts/store');
const { routeAgentEvent, routeQuotaReset } = require('../dist/runtime/alerts/router');
const { readBackgroundFailures } = require('../dist/runtime/background-diagnostics');
const { EditorFocusLease } = require('../dist/runtime/focus');
const { installRuntime, launcherPath } = require('../dist/runtime/install');
const { LockBusyError } = require('../dist/runtime/locks');
const { handleDueQuotaReset, readQuotaResets, rememberQuotaResetReadings, rememberQuotaResets, resetCatchUpMs } = require('../dist/runtime/quota-resets');
const { QuotaResetWatcher, processDueQuotaResets, startQuotaResetWatcher, watchQuotaResets } = require('../dist/runtime/quota-reset-watcher');
const { fixtureEnvironment, preloadLauncher, tempDirectory } = require('./helpers/fixture.cjs');

const cli = resolve(__dirname, '../dist/runtime/cli.js');
const iso = value => new Date(value).toISOString();

async function temporaryHomes(t) {
  const home = await tempDirectory(t, 'AgentDeck quota resets ');
  const env = fixtureEnvironment(home, { AGENTDECK_HOME: home, CODEX_HOME: join(home, 'provider home') });
  return { home, env };
}

function quotaSnapshot(observedAt, fiveHour, weekly) {
  return {
    provider: 'codex', status: 'available', observedAt: iso(observedAt), windows: [
      { kind: 'primary', durationMinutes: 300, resetsAt: iso(fiveHour), usedPercent: 100 },
      { kind: 'secondary', durationMinutes: 10_080, resetsAt: iso(weekly), usedPercent: 20 },
    ],
  };
}

function run(env, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 8000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function eventually(probe) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await probe();
    if (result) return result;
    await setTimeout(60);
  }
  assert.fail('The quota reset watcher did not finish the expected work');
}

test('watching a corrupt reset schedule quarantines it and accepts fresh deadlines', async t => {
  const { home, env } = await temporaryHomes(t);
  const path = join(home, 'quota-resets.json');
  await updateAlertSettings({ desktopEnabled: true }, home);
  await writeFile(path, '{"invalid":true}');
  await watchQuotaResets(home);
  assert.deepEqual(await readQuotaResets(home), []);
  const copies = (await fs.readdir(home)).filter(name => name.startsWith('quota-resets.json.corrupt-'));
  assert.equal(copies.length, 1);
  assert.equal(await readFile(join(home, copies[0]), 'utf8'), '{"invalid":true}');
  const now = Date.now();
  await rememberQuotaResets(quotaSnapshot(now, now + 60_000, now + 3_600_000), env.CODEX_HOME, home, now);
  assert.equal((await readQuotaResets(home)).length, 2);
});

test('reset delivery holds a per-reset claim while concurrent schedule writes and agent alerts finish', async t => {
  const { home, env } = await temporaryHomes(t);
  const now = Date.now();
  const dueAt = now + 1000;
  await updateAlertSettings({ desktopEnabled: true }, home);
  await rememberQuotaResets(quotaSnapshot(now, dueAt, now + 3_600_000), env.CODEX_HOME, home, now);
  const [reset] = (await readQuotaResets(home)).filter(entry => entry.window === 'five-hour');
  const updated = quotaSnapshot(dueAt, dueAt + 18_000_000, now + 3_600_000);
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const callbackError = new Error('fixture delivery interruption');
  const interrupted = handleDueQuotaReset(reset.id, home, dueAt, async entry => {
    await routeQuotaReset(entry.id, {
      kind: 'quota.reset', provider: 'codex', window: 'five-hour', resetsAt: iso(dueAt), occurredAt: iso(dueAt),
    }, home);
    entered();
    await held;
    throw callbackError;
  });
  const rejected = assert.rejects(interrupted, callbackError);
  try {
    await Promise.race([started, interrupted]);
    await Promise.all([
      rememberQuotaResets(updated, env.CODEX_HOME, home, dueAt),
      routeAgentEvent({
        kind: 'agent.finished', sourceEvent: 'Stop', provider: 'codex', sessionId: 'session', occurredAt: iso(dueAt),
      }, home),
    ]);
  } finally {
    release();
    await rejected;
  }
  assert.equal((await readQuotaResets(home)).find(entry => entry.id === reset.id).handled, false);
  // The pending reset reuses the already queued alert after the interrupted claim.
  await updateAlertSettings({ desktopEnabled: false }, home);
  await processDueQuotaResets(home, dueAt);
  assert.equal((await readQuotaResets(home)).find(entry => entry.id === reset.id).handled, true);
  assert.equal((await readAlerts(home)).history.filter(alert => alert.id === reset.id).length, 1);
});

test('quota reset schedule updates future deadlines, rejects stale reads and keeps due windows once', async t => {
  const { home, env } = await temporaryHomes(t);
  const now = Date.now();
  const weekly = now + 60_000;
  const original = quotaSnapshot(now, now + 5000, weekly);
  const updated = quotaSnapshot(now + 1000, now + 10_000, weekly);
  await rememberQuotaResets(original, env.CODEX_HOME, home, now);
  await rememberQuotaResets(updated, env.CODEX_HOME, home, now + 1000);
  await rememberQuotaResets(original, env.CODEX_HOME, home, now + 1500);
  const current = await readQuotaResets(home);
  assert.equal(current.length, 2);
  assert.equal(current.find(entry => entry.window === 'five-hour').resetsAt, now + 10_000);

  await processDueQuotaResets(home, now + 9000);
  assert.equal((await readAlerts(home)).history.length, 0);
  // A fresh quota reading at reset already reports the next window. The prior scheduled deadline is still due.
  await rememberQuotaResets(quotaSnapshot(now + 10_000, now + 18_010_000, weekly), env.CODEX_HOME, home, now + 10_000);
  await processDueQuotaResets(home, now + 10_000);
  await processDueQuotaResets(home, now + 10_500);
  const history = (await readAlerts(home)).history;
  assert.equal(history.length, 1);
  assert.equal(history[0].category, 'quotaReset');
  assert.equal(history[0].event.resetsAt, iso(now + 10_000));
  assert.equal(history[0].delivery, 'disabled');
});

test('deadline jitter across a minute boundary keeps the latest reset time and the existing alert ID', async t => {
  const { home, env } = await temporaryHomes(t);
  const boundary = Math.floor(Date.now() / 60_000) * 60_000 + 120_000;
  const now = boundary - 20_000;
  const weekly = boundary + 6 * 86_400_000;
  await rememberQuotaResets(quotaSnapshot(now, boundary - 1000, weekly), env.CODEX_HOME, home, now);
  const file = join(home, 'quota-resets.json');
  const legacy = await readQuotaResets(home);
  legacy.find(entry => entry.window === 'five-hour').id = 'legacy-reset-id';
  await writeFile(file, JSON.stringify(legacy));

  await rememberQuotaResets(quotaSnapshot(now + 1000, boundary + 1000, weekly), env.CODEX_HOME, home, now + 1000);
  await processDueQuotaResets(home, boundary);
  assert.equal((await readAlerts(home)).history.length, 0);
  await processDueQuotaResets(home, boundary + 1000);

  await rememberQuotaResets(quotaSnapshot(boundary + 1100, boundary + 2000, weekly), env.CODEX_HOME, home, boundary + 1100);
  await processDueQuotaResets(home, boundary + 2000);
  const history = (await readAlerts(home)).history;
  assert.equal(history.length, 1);
  assert.equal(history[0].id, 'legacy-reset-id');
  assert.equal(history[0].event.resetsAt, iso(boundary + 1000));
  assert.equal((await readQuotaResets(home)).length, 2);
});

test('a verified active account claims a matching profile deadline while same-time saved accounts stay independent', async t => {
  const { home, env } = await temporaryHomes(t);
  const now = Date.now();
  const initial = quotaSnapshot(now, now + 60_000, now + 3_600_000);
  await rememberQuotaResets(initial, env.CODEX_HOME, home, now);
  const defaults = await readQuotaResets(home);
  const active = { ...initial, accountId: 'acct_one', accountLabel: 'Work work@example.test', mirrorsProfile: true };
  const inactive = { ...initial, accountId: 'acct_two', accountLabel: 'Personal' };
  await rememberQuotaResetReadings([inactive, active], env.CODEX_HOME, home, now);
  await rememberQuotaResets(initial, env.CODEX_HOME, home, now);
  // Both sources still report the same deadlines after switching to the other saved account.
  await rememberQuotaResetReadings([{ ...active, mirrorsProfile: false }, { ...inactive, mirrorsProfile: true }], env.CODEX_HOME, home, now);
  await rememberQuotaResets(initial, env.CODEX_HOME, home, now);
  const scheduled = await readQuotaResets(home);
  assert.equal(scheduled.length, 4);
  assert.deepEqual(scheduled.filter(row => row.accountId === active.accountId).map(row => row.id).sort(), defaults.map(row => row.id).sort());

  await processDueQuotaResets(home, now + 60_000);
  await processDueQuotaResets(home, now + 3_600_000);
  const { history } = await readAlerts(home);
  assert.deepEqual(history.map(row => [row.event.accountId, row.event.window]).sort(), [
    ['acct_one', 'five-hour'], ['acct_one', 'weekly'], ['acct_two', 'five-hour'], ['acct_two', 'weekly'],
  ]);
  assert.equal(new Set(history.map(row => row.id)).size, 4);
  assert.equal(alertText(history.find(row => row.event.accountId === 'acct_one').event).title, 'AgentDeck · Codex (Work [email])');
  assert.doesNotMatch(JSON.stringify(history) + await readFile(join(home, 'quota-resets.json'), 'utf8'), /work@example/);
});

test('a recently delivered profile reset keeps its alert ID when a saved account reports a slightly later deadline', async t => {
  const { home, env } = await temporaryHomes(t);
  const boundary = Math.floor(Date.now() / 60_000) * 60_000 + 120_000;
  const now = boundary - 20_000;
  const original = quotaSnapshot(now, boundary - 1000, boundary + 3_600_000);
  await rememberQuotaResets(original, env.CODEX_HOME, home, now);
  await processDueQuotaResets(home, boundary - 900);
  const [delivered] = (await readAlerts(home)).history;
  const corrected = quotaSnapshot(boundary - 800, boundary + 1000, boundary + 3_600_000);
  await rememberQuotaResetReadings([{ ...corrected, accountId: 'acct_active', mirrorsProfile: true }], env.CODEX_HOME, home, boundary - 800);
  await processDueQuotaResets(home, boundary + 1000);
  assert.deepEqual((await readAlerts(home)).history.map(row => row.id), [delivered.id]);
  const reset = (await readQuotaResets(home)).find(row => row.window === 'five-hour');
  assert.equal(reset.accountId, 'acct_active');
  assert.equal(reset.id, delivered.id);
  assert.equal(reset.handled, true);
});

test('the watcher rechecks a pending profile deadline that a named account replaced', async t => {
  const { home, env } = await temporaryHomes(t);
  const now = Date.now();
  const dueAt = now + 60_000;
  const initial = quotaSnapshot(now, dueAt, now + 3_600_000);
  await rememberQuotaResets(initial, env.CODEX_HOME, home, now);
  const named = { ...initial, accountId: 'acct_active', accountLabel: 'Work' };
  await rememberQuotaResetReadings([named], env.CODEX_HOME, home, now);

  const schedule = join(home, 'quota-resets.json');
  let observed = false;
  const realOpen = fs.open;
  t.mock.method(fs, 'open', async (path, ...args) => {
    const handle = await realOpen(path, ...args);
    if (path === schedule && !observed) {
      observed = true;
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        await rememberQuotaResetReadings([{ ...named, mirrorsProfile: true }], env.CODEX_HOME, home, dueAt - 1000);
      };
    }
    return handle;
  });
  await processDueQuotaResets(home, dueAt);
  assert.equal(observed, true);
  assert.deepEqual((await readAlerts(home)).history.map(row => row.event.accountId), ['acct_active']);
});

test('the batched schedule retains both deadlines for more than 50 saved accounts', async t => {
  const { home, env } = await temporaryHomes(t);
  const now = Date.now();
  const reading = quotaSnapshot(now, now + 6000, now + 60_000);
  const accounts = Array.from({ length: 64 }, (_, number) => ({ ...reading, accountId: `acct_${number}` }));
  await rememberQuotaResetReadings(accounts, env.CODEX_HOME, home, now);
  const scheduled = await readQuotaResets(home);
  assert.equal(scheduled.length, 128);
  for (const { accountId } of accounts) {
    assert.deepEqual(scheduled.filter(row => row.accountId === accountId).map(row => row.window).sort(), ['five-hour', 'weekly']);
  }
});

test('watcher retries transient reads and releases its lock when the reset category is disabled', async t => {
  const { home, env } = await temporaryHomes(t);
  await updateAlertSettings({ desktopEnabled: true }, home);
  const now = Date.now();
  await rememberQuotaResets(quotaSnapshot(now, now + 1500, now + 10_000), env.CODEX_HOME, home, now);
  let scheduleReads = 0;
  const schedule = join(home, 'quota-resets.json');
  const realOpen = fs.open;
  t.mock.method(fs, 'open', async (path, ...args) => {
    if (path === schedule && ++scheduleReads === 1) {
      throw Object.assign(new Error('transient file lock'), { code: 'EBUSY' });
    }
    return realOpen(path, ...args);
  });
  const watcher = watchQuotaResets(home);
  await eventually(() => scheduleReads >= 2);
  await updateAlertSettings({ quotaReset: false }, home);
  await watcher;
  await assert.rejects(stat(join(home, 'quota-reset-watcher.lock')), { code: 'ENOENT' });
  assert.equal((await readAlerts(home)).history.length, 0);
  assert.ok((await readQuotaResets(home)).every(entry => !entry.handled));
});

test('watcher records lock contention in the schedule after exhausting retries', async t => {
  const { home } = await temporaryHomes(t);
  await updateAlertSettings({ desktopEnabled: true }, home);
  const busy = new LockBusyError('Reset schedule is locked.');
  const delays = [];
  let scheduleReads = 0;
  const watcher = new QuotaResetWatcher(home, {
    readSchedule: async () => { scheduleReads++; throw busy; },
    wait: async delay => { delays.push(delay); },
  });

  await assert.rejects(watcher.watch(), error => error === busy);
  assert.equal(scheduleReads, 9);
  assert.deepEqual(delays, [250, 500, 1000, 2000, 4000, 8000, 15_000, 15_000]);
  await assert.rejects(stat(join(home, 'quota-reset-watcher.lock')), { code: 'ENOENT' });
  const [failure] = await readBackgroundFailures(home);
  assert.equal(failure.component, 'quota-reset-watcher');
  assert.equal(failure.phase, 'watch');
});

test('watcher rechecks for new deadlines after lease loss or runtime replacement', async t => {
  const { home } = await temporaryHomes(t);
  for (const reason of ['lease lost', 'runtime upgraded']) {
    const calls = [];
    let now = Date.parse('2026-12-01T10:00:00Z');
    let held = false;
    let release = 'old';
    let renewal = 0;
    let schedule = [{ handled: false, resetsAt: now + 90_000 }];
    const watcher = new QuotaResetWatcher(home, {
      clock: () => now,
      wait: async delay => { assert.equal(delay, 45_000); calls.push('wait'); now += delay; release = 'new'; },
      isEnabled: async () => true,
      isLocked: async () => { calls.push('check lock'); return held; },
      withLease: async (_path, useLease, options) => {
        assert.deepEqual(options, { verifyOwnerIdentity: true, sweepStaging: true, lease: true });
        held = true;
        try {
          await useLease(async () => {
            calls.push('renew');
            if (++renewal === 2 && reason === 'lease lost') throw Object.assign(new Error('Lost lease'), { code: 'ENOENT' });
          });
        } finally {
          held = false;
          schedule = [{ handled: false, resetsAt: now + 60_000 }];
          calls.push('release');
        }
      },
      currentRelease: async () => { calls.push('read release'); return release; },
      readSchedule: async () => { calls.push(held ? 'watch schedule' : 'restart schedule'); return schedule; },
      processDue: async () => assert.fail('This watcher should leave future deadlines pending'),
      launcher: { launch: async (targetHome, command) => {
        assert.equal(targetHome, home);
        assert.deepEqual(command, ['watch-quota-resets']);
        calls.push('restart');
        return true;
      } },
    });

    await watcher.watch();
    const releaseProbe = reason === 'lease lost' ? [] : ['read release'];
    assert.deepEqual(calls, ['renew', 'read release', 'watch schedule', 'wait', 'renew', ...releaseProbe,
      'release', 'check lock', 'restart schedule', 'restart']);
  }
});

test('watcher records a missing launcher and a detached spawn failure when a reset is pending', async t => {
  const { home, env } = await temporaryHomes(t);
  const runtime = await installRuntime(process.execPath, home);
  const launcher = launcherPath(home);
  const source = await readFile(launcher);
  await fs.unlink(launcher);
  await updateAlertSettings({ desktopEnabled: true }, home);
  const now = Date.now();
  await rememberQuotaResets(quotaSnapshot(now, now + 60_000, now + 120_000), env.CODEX_HOME, home, now);

  await startQuotaResetWatcher(home);
  const [failure] = await readBackgroundFailures(home);
  assert.equal(failure.component, 'quota-reset-watcher');
  assert.equal(failure.phase, 'start');
  assert.equal(failure.code, 'ENOENT');

  await fs.unlink(join(home, 'diagnostics', 'quota-reset-watcher.json'));
  await writeFile(launcher, source);
  await writeFile(join(home, 'runtime', 'current.json'), JSON.stringify({ ...runtime, node: join(home, 'missing', 'node.exe') }));
  await startQuotaResetWatcher(home);
  assert.deepEqual((await readBackgroundFailures(home)).map(({ component, phase, code }) => ({ component, phase, code })),
    [{ component: 'quota-reset-watcher', phase: 'start', code: 'ENOENT' }]);
});

test('quota reset delivery respects focus and discards stale deadlines outside the catch-up window', async t => {
  const { home, env } = await temporaryHomes(t);
  const now = Date.now();
  const lease = new EditorFocusLease(home);
  await lease.renew();
  await updateAlertSettings({ desktopEnabled: true, suppressWhenEditorFocused: true }, home);
  await rememberQuotaResets(quotaSnapshot(now, now + 5000, now + 10_000), env.CODEX_HOME, home, now);
  await processDueQuotaResets(home, now + 5000);
  const history = (await readAlerts(home)).history;
  assert.equal(history[0].delivery, 'focused');
  await lease.clear();
  await processDueQuotaResets(home, now + 10_000 + resetCatchUpMs + 1);
  assert.equal((await readAlerts(home)).history.length, 1);
  assert.ok((await readQuotaResets(home)).every(entry => entry.handled));
});

test('installed watcher sends one alert for each independent 5-hour and weekly deadline after the quota CLI exits', async t => {
  const { home, env } = await temporaryHomes(t);
  run(env, 'runtime', 'install');
  run(env, 'alerts', 'settings', 'desktopEnabled=true', 'lowQuota=false');
  const preload = join(home, 'desktop-fixture.cjs');
  const calls = join(home, 'desktop-calls.jsonl');
  await writeFile(preload, `
    const child = require('node:child_process');
    const { appendFileSync, readFileSync } = require('node:fs');
    const { join } = require('node:path');
    child.execFile = (executable, args, options, callback) => {
      appendFileSync(process.env.AGENTDECK_TEST_TOAST_LOG, JSON.stringify({ executable, args }) + '\\n');
      const { history } = JSON.parse(readFileSync(join(process.env.AGENTDECK_HOME, 'alerts.json'), 'utf8'));
      const alert = history.find(entry => entry.id === process.argv[3]);
      setTimeout(() => callback(null, '', ''), alert.event.window === 'five-hour' ? 2000 : 0);
    };
  `);
  await preloadLauncher(home, preload);
  const testEnv = { ...env, AGENTDECK_TEST_TOAST_LOG: calls };
  const session = join(env.CODEX_HOME, 'sessions', '2026', '11', '30');
  await mkdir(session, { recursive: true });
  const now = Date.now();
  const resetsAt = now + 3000;
  await writeFile(join(session, 'rollout-quota-reset-fixture.jsonl'), JSON.stringify({
    timestamp: iso(now), type: 'event_msg', payload: { type: 'token_count', rate_limits: {
      primary: { used_percent: 100, window_minutes: 300, resets_at: resetsAt },
      secondary: { used_percent: 90, window_minutes: 10080, resets_at: resetsAt },
    } },
  }));
  assert.equal(run(testEnv, 'quotas').status, 'available');
  assert.equal(run(testEnv, 'quotas').status, 'available');
  await eventually(async () => {
    const history = (await readAlerts(home)).history.filter(entry => entry.category === 'quotaReset');
    return history.some(entry => entry.event.window === 'weekly' && entry.delivery === 'sent') &&
      history.some(entry => entry.event.window === 'five-hour' && entry.delivery === 'sending');
  });
  const history = await eventually(async () => {
    const history = (await readAlerts(home)).history.filter(entry => entry.category === 'quotaReset');
    return history.length === 2 && history.every(entry => entry.delivery === 'sent') ? history : undefined;
  });
  assert.deepEqual(history.map(entry => entry.event.window).sort(), ['five-hour', 'weekly']);
  assert.deepEqual(history.map(entry => alertText(entry.event).body).sort(), [
    '5-hour usage window reached its scheduled reset.', 'Weekly usage window reached its scheduled reset.',
  ]);
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 2);
  assert.ok(history.every(entry => Date.parse(entry.event.occurredAt) >= resetsAt));
  await eventually(async () => {
    const lock = await stat(join(home, 'quota-reset-watcher.lock')).catch(() => undefined);
    return !lock && (await readQuotaResets(home)).every(entry => entry.handled);
  });
  assert.equal(run(testEnv, 'alerts').history.filter(entry => entry.category === 'quotaReset').length, 2);
});
