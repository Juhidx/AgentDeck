const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { mkdir, mkdtemp, readFile, rm, stat, writeFile } = fs;
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { setTimeout } = require('node:timers/promises');
const { alertText } = require('../dist/shared/alerts');
const { readAlerts, updateAlertSettings } = require('../dist/runtime/alerts/store');
const { EditorFocusLease } = require('../dist/runtime/focus');
const { readQuotaResets, rememberQuotaResets, resetCatchUpMs } = require('../dist/runtime/quota-resets');
const { processDueQuotaResets, watchQuotaResets } = require('../dist/runtime/quota-reset-watcher');

const cli = resolve(__dirname, '../dist/runtime/cli.js');
const iso = value => new Date(value).toISOString();

async function temporaryHomes(t) {
  const home = await mkdtemp(join(tmpdir(), 'AgentDeck quota resets '));
  const env = { ...process.env, AGENTDECK_HOME: home, CODEX_HOME: join(home, 'provider home') };
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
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

test('saved account schedules in the same provider home each produce their own alert', async t => {
  const { home, env } = await temporaryHomes(t);
  const now = Date.now();
  const snapshot = quotaSnapshot(now, now + 5000, now + 60_000);
  await rememberQuotaResets(snapshot, env.CODEX_HOME, home, now, 'acct_one');
  await rememberQuotaResets(snapshot, env.CODEX_HOME, home, now, 'acct_two');
  await processDueQuotaResets(home, now + 5000);
  await processDueQuotaResets(home, now + 6000);
  const history = (await readAlerts(home)).history;
  assert.deepEqual(history.map(entry => entry.event.accountId).sort(), ['acct_one', 'acct_two']);
  assert.notEqual(history[0].id, history[1].id);
});

test('watcher retries transient reads and releases its lock when the reset category is disabled', async t => {
  const { home, env } = await temporaryHomes(t);
  await updateAlertSettings({ desktopEnabled: true }, home);
  const now = Date.now();
  await rememberQuotaResets(quotaSnapshot(now, now + 1500, now + 10_000), env.CODEX_HOME, home, now);
  let scheduleReads = 0;
  const schedule = join(home, 'quota-resets.json');
  t.mock.method(fs, 'readFile', async (path, ...args) => {
    if (path === schedule && ++scheduleReads === 1) {
      throw Object.assign(new Error('transient file lock'), { code: 'EBUSY' });
    }
    return readFile(path, ...args);
  });
  const watcher = watchQuotaResets(home);
  await eventually(() => scheduleReads >= 2);
  await updateAlertSettings({ quotaReset: false }, home);
  await watcher;
  await assert.rejects(stat(join(home, 'quota-reset-watcher.lock')), { code: 'ENOENT' });
  assert.equal((await readAlerts(home)).history.length, 0);
  assert.ok((await readQuotaResets(home)).every(entry => !entry.handled));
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
  const testEnv = { ...env, NODE_OPTIONS: `--require "${preload.replaceAll('\\', '/')}"`, AGENTDECK_TEST_TOAST_LOG: calls };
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
