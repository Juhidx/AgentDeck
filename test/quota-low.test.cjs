const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { editAlerts, readAlerts } = require('../dist/runtime/alerts/store');
const { checkLowQuota, checkLowQuotaReadings } = require('../dist/runtime/quota-low');
const { alertText } = require('../dist/shared/alerts');

const minute = 60_000;
const iso = value => new Date(value).toISOString();
const cli = resolve(__dirname, '../dist/runtime/cli.js');

async function temporaryHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'AgentDeck low quota '));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return home;
}

function snapshot(provider, observedAt, resetsAt, usedPercent) {
  return { provider, status: 'available', observedAt: iso(observedAt), windows: [
    { kind: 'primary', durationMinutes: 300, resetsAt: iso(resetsAt), usedPercent },
  ] };
}

test('low-quota thresholds deduplicate concurrent readings, reset jitter and history eviction', async t => {
  const home = await temporaryHome(t);
  const providerHome = join(home, 'codex');
  const boundary = Math.floor(Date.now() / minute) * minute + 60 * minute;
  const now = boundary - 15 * minute;
  const first = snapshot('codex', now, boundary - 1000, 80);
  const jitter = snapshot('codex', now, boundary + 1000, 80);
  await Promise.all([checkLowQuota(first, providerHome, home, 'acct_one', now),
    checkLowQuota(jitter, providerHome, home, 'acct_one', now)]);
  let history = (await readAlerts(home)).history;
  assert.deepEqual(history.map(entry => entry.event.thresholdLeft), [20]);
  assert.equal(history[0].delivery, 'disabled');
  assert.equal(alertText(history[0].event).body, '5-hour quota has 20% left.');

  await editAlerts(home, async state => {
    state.history.length = 0;
    return { value: undefined, changed: true };
  });
  await checkLowQuota(jitter, providerHome, home, 'acct_one', now);
  assert.equal((await readAlerts(home)).history.length, 0);

  const critical = snapshot('codex', now, boundary + 1000, 95);
  await checkLowQuota(critical, providerHome, home, 'acct_one', now);
  await checkLowQuota(critical, providerHome, home, 'acct_two', now);
  await checkLowQuota(jitter, providerHome, home, 'acct_two', now);
  history = (await readAlerts(home)).history;
  assert.deepEqual(history.map(entry => [entry.event.accountId, entry.event.thresholdLeft]), [['acct_two', 5], ['acct_one', 5]]);

  const next = boundary + 2000;
  await checkLowQuota(critical, providerHome, home, 'acct_one', next);
  assert.equal((await readAlerts(home)).history.length, 2);
  await checkLowQuota(snapshot('codex', next, next + 300 * minute, 85), providerHome, home, 'acct_one', next);
  assert.equal((await readAlerts(home)).history[0].event.thresholdLeft, 20);
  assert.equal((await readAlerts(home)).history.length, 3);
});

test('named low-quota warnings absorb matching profile markers and stay separate through account switches', async t => {
  const home = await temporaryHome(t);
  const providerHome = join(home, 'codex');
  const now = Date.now();
  const reset = now + 60 * minute;
  const warning = snapshot('codex', now, reset, 81);
  const active = { ...warning, accountId: 'acct_one', accountLabel: 'Work work@example.test', mirrorsProfile: true };
  const inactive = { ...warning, accountId: 'acct_two', accountLabel: 'Personal' };

  await checkLowQuota(warning, providerHome, home, 'default', now);
  const [unlabeled] = (await readAlerts(home)).history;
  await checkLowQuotaReadings([active, inactive], providerHome, home, now);
  const adopted = (await readAlerts(home)).history;
  assert.equal(adopted.length, 2);
  assert.equal(adopted[1].id, unlabeled.id);
  assert.equal(adopted[1].event.accountId, active.accountId);
  assert.equal(alertText(adopted[1].event).title, 'AgentDeck · Codex (Work [email])');
  assert.doesNotMatch(await readFile(join(home, 'alerts.json'), 'utf8'), /work@example/);

  const critical = snapshot('codex', now + 1, reset, 95);
  await checkLowQuotaReadings([{ ...active, mirrorsProfile: false }, { ...inactive, mirrorsProfile: true }], providerHome, home, now + 1);
  const readings = [{ ...active, ...critical, mirrorsProfile: false }, { ...inactive, ...critical, mirrorsProfile: true }];
  await Promise.all([
    checkLowQuotaReadings(readings, providerHome, home, now + 1),
    checkLowQuotaReadings(readings, providerHome, home, now + 1),
  ]);
  await checkLowQuota(critical, providerHome, home, 'default', now + 1);
  const { history } = await readAlerts(home);
  assert.deepEqual(history.map(row => [row.event.accountId, row.event.thresholdLeft]).sort(), [
    ['acct_one', 20], ['acct_one', 5], ['acct_two', 20], ['acct_two', 5],
  ]);
});

test('local Codex and Claude CLI quota readings route low-quota alerts through shared settings', async t => {
  const home = await temporaryHome(t);
  const env = { ...process.env, AGENTDECK_HOME: home, CODEX_HOME: join(home, 'codex'), CLAUDE_CONFIG_DIR: join(home, 'claude') };
  const sessions = join(env.CODEX_HOME, 'sessions', '2026', '12', '01');
  const run = (args, input) => {
    const result = spawnSync(process.execPath, [cli, ...args], { env, input, encoding: 'utf8', timeout: 8000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const now = Date.now();
  const reset = now + 60 * minute;
  await mkdir(sessions, { recursive: true });
  await writeFile(join(sessions, 'rollout-low-quota.jsonl'), JSON.stringify({ timestamp: iso(now), type: 'event_msg', payload: {
    type: 'token_count', rate_limits: { primary: { used_percent: 81, window_minutes: 300, resets_at: reset } },
  } }));
  assert.equal(JSON.parse(run(['quotas'])).status, 'available');
  assert.equal(JSON.parse(run(['alerts', 'settings', 'lowQuota=false'])).lowQuota, false);
  const usage = JSON.stringify({ rate_limits: { seven_day: { used_percentage: 96, resets_at: iso(reset) } } });
  assert.equal(run(['claude-statusline'], usage).trim(), 'Claude Code | 7d 96%');
  const alerts = JSON.parse(run(['alerts']));
  assert.deepEqual(alerts.history.map(entry => [entry.event.provider, entry.event.window, entry.event.thresholdLeft, entry.delivery]), [
    ['claude', 'weekly', 5, 'filtered'], ['codex', 'five-hour', 20, 'disabled'],
  ]);
  assert.ok(alerts.history.every(entry => entry.category === 'lowQuota'));
  assert.equal(alerts.lowQuotaCycles, undefined);
});
