const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout } = require('node:timers/promises');
const { readAlerts } = require('../dist/runtime/alerts/store');
const { readQuotaResets } = require('../dist/runtime/quota-resets');

const cli = join(__dirname, '../dist/runtime/cli.js');
const hour = 3600_000;

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'AgentDeck saved quota fixtures '));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = {
    ...process.env, AGENTDECK_HOME: home, CODEX_HOME: join(home, 'codex'), CLAUDE_CONFIG_DIR: join(home, 'claude'),
    AGENTDECK_CODEX_RESET_GRANTS: '0', AGENTDECK_CLAUDE_USAGE_LIMITS: '0', NODE_OPTIONS: '', AGENTDECK_TEST_REJECT_USAGE: '',
    AGENTDECK_TEST_LOW_QUOTA: '0', AGENTDECK_TEST_RESET_AT: '',
  };
  await Promise.all([mkdir(env.CODEX_HOME), mkdir(env.CLAUDE_CONFIG_DIR)]);
  const preload = join(home, 'mock-usage.cjs');
  const trace = join(home, 'provider-requests.log');
  await writeFile(preload, `
    const assert = require('node:assert/strict');
    const { appendFileSync } = require('node:fs');
    globalThis.fetch = async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      const fixtureId = /^Bearer fixture-access-(first|second|rotated|expired)$/.exec(options.headers.Authorization)?.[1];
      assert.ok(fixtureId);
      const standard = { first: 24, second: 66, rotated: 78 }[fixtureId];
      assert.ok(standard, 'Expired credentials must never be sent');
      const low = process.env.AGENTDECK_TEST_LOW_QUOTA === '1';
      const used = low ? (fixtureId === 'first' ? 96 : 82) : standard;
      const futureReset = Number(process.env.AGENTDECK_TEST_RESET_AT) || Date.now() + ${hour};
      const { hostname, pathname } = new URL(url);
      appendFileSync(${JSON.stringify(trace)}, JSON.stringify([hostname, pathname, fixtureId]) + '\\n');
      if (process.env.AGENTDECK_TEST_REJECT_USAGE === fixtureId) return new Response(null, { status: 401 });
      if (hostname === 'chatgpt.com') {
        const workspace = fixtureId === 'rotated' ? 'second' : fixtureId;
        assert.equal(options.headers['ChatGPT-Account-Id'], 'provider-workspace-' + workspace);
        if (pathname === '/backend-api/wham/rate-limit-reset-credits') {
          return Response.json({ credits: [{ status: 'available', reset_type: 'codex_rate_limits', expires_at: futureReset }] });
        }
        assert.equal(pathname, '/backend-api/wham/usage');
        return Response.json({ account_id: 'provider-workspace-' + workspace, user_id: 'private-provider-user',
          rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 18_000, reset_at: futureReset / 1000 },
            secondary_window: { used_percent: low ? 81 : 36, limit_window_seconds: 604_800, reset_at: futureReset / 1000 } },
          token: 'fixture-access-hidden' });
      }
      assert.equal(url, 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1');
      return Response.json({ five_hour: { utilization: used, resets_at: futureReset },
        ...(low && { seven_day: { utilization: 81, resets_at: futureReset } }),
        cedar_ember: { eligible: true, grants: [{ type: 'session', resets_left: 1, ends_at: futureReset }] },
        token: 'fixture-access-hidden' });
    };
  `);
  function run(args, expectedStatus = 0) {
    const result = spawnSync(process.execPath, ['--require', preload, cli, ...args], { env, encoding: 'utf8', timeout: 15_000 });
    assert.equal(result.status, expectedStatus, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-(access|refresh)|provider-workspace|private-provider-user/);
    return expectedStatus === 0 ? JSON.parse(result.stdout) : result.stderr;
  }
  const requests = async () => (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { home, env, run, trace, requests };
}

test('standalone Codex quotas refresh saved accounts separately and verify credentials before cache reuse', async t => {
  const { home, env, run, requests } = await fixture(t);
  const file = join(env.CODEX_HOME, 'auth.json');
  const auth = (id, access = id) => JSON.stringify({ auth_mode: 'chatgpt', tokens: {
    account_id: 'provider-workspace-' + id, access_token: 'fixture-access-' + access, refresh_token: 'fixture-refresh-' + id,
  } });
  const save = async id => {
    await writeFile(file, auth(id));
    return run(['accounts', 'import', 'codex']);
  };
  const first = await save('first');
  const second = await save('second');
  const cards = run(['quotas', 'codex', '--all-accounts', '--refresh']);
  assert.deepEqual(cards.map(card => [card.accountId, card.isActive, card.source, card.windows[0].usedPercent]), [
    [first.accountId, false, 'oauth-api', 24], [second.accountId, true, 'oauth-api', 66],
  ]);
  assert.deepEqual(cards[0].windows.map(window => window.durationMinutes), [300, 10_080]);
  assert.equal(cards[0].resetGrants, undefined);
  assert.deepEqual(run(['quotas', 'codex', '--account', first.accountId]), cards[0]);
  assert.deepEqual((await requests()).map(request => request[2]).sort(), ['first', 'second']);

  await writeFile(file, auth('second', 'rotated'));
  env.AGENTDECK_CODEX_RESET_GRANTS = '1';
  const rotated = run(['quotas', 'codex', '--account', second.accountId, '--refresh']);
  assert.equal(rotated.windows[0].usedPercent, 78);
  assert.equal(rotated.resetGrants[0].kind, 'full');
  assert.equal(await readFile(file, 'utf8'), auth('second', 'rotated'));
  const trace = await requests();
  assert.deepEqual(trace.slice(2).map(row => row.slice(1)), [
    ['/backend-api/wham/usage', 'rotated'], ['/backend-api/wham/rate-limit-reset-credits', 'rotated'],
  ]);

  const secret = join(home, 'accounts', 'codex', 'secrets', `${first.accountId}.json`);
  await writeFile(secret, auth('second'));
  assert.equal(run(['quotas', 'codex', '--account', first.accountId]).status, 'unreadable');
  assert.match(run(['quotas', 'codex', '--account', '../../invalid'], 1), /No saved account matches/);
  assert.deepEqual(await requests(), trace);
  const historyFolder = join(home, 'quotas', 'history');
  const history = await readdir(historyFolder);
  assert.ok(history.some(name => name.endsWith(`${first.accountId}.jsonl`)));
  assert.ok(history.some(name => name.endsWith(`${second.accountId}.jsonl`)));
  await assertRedactedUsageFiles(home);
});

test('standalone Claude saved quotas honor opt-in, retain cached usage after rejection, and keep credentials read-only', async t => {
  const { home, env, run, trace, requests } = await fixture(t);
  const file = join(env.CLAUDE_CONFIG_DIR, '.credentials.json');
  const auth = (id, expiresAt) => JSON.stringify({ claudeAiOauth: {
    accessToken: 'fixture-access-' + id, refreshToken: 'fixture-refresh-' + id, expiresAt,
  } });
  const save = async (id, content) => {
    await writeFile(file, content);
    return run(['accounts', 'import', 'claude', '--label', id]);
  };
  const expired = await save('expired', auth('expired', Date.now() - hour));
  const first = await save('first', auth('first', Date.now() + hour));
  const secondAuth = auth('second', Date.now() + hour);
  const second = await save('second', secondAuth);
  const all = ['quotas', 'claude', '--all-accounts'];
  const disabled = run(all);
  assert.ok(disabled.every(card => card.source === 'cached-inactive' && card.status === 'no-data' && card.hint));
  assert.deepEqual(await readQuotaResets(home), []);
  await assert.rejects(readFile(trace, 'utf8'), { code: 'ENOENT' });

  env.AGENTDECK_CLAUDE_USAGE_LIMITS = '1';
  const live = run(all);
  assert.deepEqual(live.map(card => [card.accountId, card.isActive, card.status, card.windows[0]?.usedPercent]), [
    [expired.accountId, false, 'auth-required', undefined], [first.accountId, false, 'available', 24],
    [second.accountId, true, 'available', 66],
  ]);
  assert.equal(live[1].resetGrants[0].kind, 'five-hour');
  assert.deepEqual((await requests()).map(row => row[2]).sort(), ['first', 'second']);

  const quotaFolder = join(home, 'quotas');
  const saved = (await readdir(quotaFolder)).find(name => name.endsWith(`${first.accountId}.json`));
  const cachePath = join(quotaFolder, saved);
  const cache = JSON.parse(await readFile(cachePath, 'utf8'));
  await writeFile(cachePath, JSON.stringify({ ...cache, checkedAt: Date.now() - 61_000 }));
  env.AGENTDECK_TEST_REJECT_USAGE = 'first';
  assert.equal(run(['quotas', 'claude', '--account', first.accountId, '--refresh']).status, 'auth-required');
  env.AGENTDECK_CLAUDE_USAGE_LIMITS = '0';
  const cached = run(['quotas', 'claude', '--account', first.accountId]);
  assert.equal(cached.source, 'cached-inactive');
  assert.equal(cached.observedAt, live[1].observedAt);
  assert.equal(cached.windows[0].usedPercent, 24);
  assert.equal(cached.resetGrants, undefined);
  const scheduled = await readQuotaResets(home);
  assert.deepEqual(scheduled.map(row => [row.accountId, row.accountLabel]).sort(), [
    [first.accountId, first.label], [second.accountId, second.label],
  ].sort());
  assert.equal((await requests()).length, 3);
  assert.equal(await readFile(file, 'utf8'), secondAuth);
  await assertRedactedUsageFiles(home);
});

test('the standalone saved quota command delivers both resets for an inactive account after it exits', async t => {
  const { home, env, run } = await fixture(t);
  const file = join(env.CODEX_HOME, 'auth.json');
  const save = async (id, label) => {
    await writeFile(file, JSON.stringify({ tokens: {
      account_id: 'provider-workspace-' + id, access_token: 'fixture-access-' + id,
    } }));
    return run(['accounts', 'import', 'codex', '--label', label]);
  };
  const inactive = await save('first', 'Work work@example.test');
  const active = await save('second', 'Personal');
  run(['runtime', 'install']);
  run(['alerts', 'settings', 'desktopEnabled=true']);
  const desktop = join(home, 'desktop-fixture.cjs');
  const delivered = join(home, 'delivered.jsonl');
  await writeFile(desktop, `
    const { appendFileSync } = require('node:fs');
    require('node:child_process').execFile = (_command, _args, _options, callback) => {
      appendFileSync(process.env.AGENTDECK_TEST_RESET_DELIVERED, process.argv[3] + '\\n');
      setImmediate(() => callback(null, '', ''));
    };
  `);
  env.NODE_OPTIONS = `--require "${desktop.replaceAll('\\', '/')}"`;
  env.AGENTDECK_TEST_RESET_DELIVERED = delivered;
  env.AGENTDECK_TEST_RESET_AT = String(Date.now() + 4000);
  const cards = run(['quotas', 'codex', '--all-accounts', '--refresh']);
  assert.deepEqual(cards.map(card => card.isActive), [false, true]);
  const deadline = Date.now() + 12_000;
  let history;
  do {
    history = (await readAlerts(home)).history;
    if (history.length === 4 && history.every(row => row.delivery === 'sent') &&
        !(await stat(join(home, 'quota-reset-watcher.lock')).catch(() => undefined))) break;
    await setTimeout(60);
  } while (Date.now() < deadline);
  assert.deepEqual(history.map(row => [row.event.accountId, row.event.window, row.delivery]).sort(), [
    [inactive.accountId, 'five-hour', 'sent'], [inactive.accountId, 'weekly', 'sent'],
    [active.accountId, 'five-hour', 'sent'], [active.accountId, 'weekly', 'sent'],
  ].sort());
  assert.ok(history.filter(row => row.event.accountId === inactive.accountId).every(row => row.event.accountLabel === 'Work [email]'));
  const calls = (await readFile(delivered, 'utf8')).trim().split('\n');
  assert.deepEqual(calls.sort(), history.map(row => row.id).sort());
  assert.doesNotMatch(JSON.stringify(history), /work@example|fixture-access|provider-workspace/);
});

test('saved quota commands warn for both windows of active and inactive accounts and skip opt-out cache', async t => {
  const { home, env, run, requests } = await fixture(t);
  env.AGENTDECK_TEST_LOW_QUOTA = '1';
  env.AGENTDECK_CLAUDE_USAGE_LIMITS = '1';
  const expected = [];
  for (const [provider, path] of [['codex', join(env.CODEX_HOME, 'auth.json')], ['claude', join(env.CLAUDE_CONFIG_DIR, '.credentials.json')]]) {
    for (const [id, label, threshold] of [['first', 'Work [email]', 5], ['second', 'Personal', 20]]) {
      const token = 'fixture-access-' + id;
      const credentials = provider === 'codex' ? { tokens: { account_id: 'provider-workspace-' + id, access_token: token } }
        : { claudeAiOauth: { accessToken: token } };
      await writeFile(path, JSON.stringify(credentials));
      const account = run(['accounts', 'import', provider, '--label', id === 'first' ? 'Work work@example.test' : label]);
      expected.push([provider, account.accountId, label, 'five-hour', threshold], [provider, account.accountId, label, 'weekly', 20]);
    }
    const all = ['quotas', provider, '--all-accounts', '--refresh'];
    assert.deepEqual(run(all).map(card => card.isActive), [false, true]);
    run(all);
  }
  const { history } = await readAlerts(home);
  assert.deepEqual(history.map(({ event }) => [event.provider, event.accountId, event.accountLabel, event.window, event.thresholdLeft]).sort(),
    expected.sort());
  assert.ok(history.every(row => row.category === 'lowQuota' && row.delivery === 'disabled'));
  assert.doesNotMatch(JSON.stringify(history), /work@example|fixture-access|provider-workspace/);
  assert.equal((await requests()).length, 4);

  await writeFile(join(home, 'alerts.json'), JSON.stringify({ history: [], settings: {} }));
  env.AGENTDECK_CLAUDE_USAGE_LIMITS = '0';
  const cached = run(['quotas', 'claude', '--all-accounts', '--refresh']);
  assert.ok(cached.every(card => card.source === 'cached-inactive' && card.status === 'available'));
  assert.deepEqual((await readAlerts(home)).history, []);
  assert.equal((await requests()).length, 4);
});

async function assertRedactedUsageFiles(home) {
  const root = join(home, 'quotas');
  for (const folder of [root, join(root, 'history')]) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      assert.doesNotMatch(await readFile(join(folder, entry.name), 'utf8'),
        /fixture-(access|refresh)|provider-workspace|private-provider-user/);
    }
  }
}
