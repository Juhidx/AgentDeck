const assert = require('node:assert/strict');
const { fixtureEnvironment, tempDirectory, withEnvOverrides } = require('./helpers/fixture.cjs');
const { spawnSync } = require('node:child_process');
const { mkdir, readdir, readFile, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');

const { join } = require('node:path');
const { test } = require('node:test');
const { readAlerts, updateAlertSettings } = require('../dist/runtime/alerts/store');
const { processDueQuotaResets } = require('../dist/runtime/quota-reset-watcher');
const { readQuotaResets } = require('../dist/runtime/quota-resets');
const { AccountVaultRegistry } = require('../dist/runtime/accounts/registry');
const { hash } = require('../dist/runtime/files');
const { CodexQuotaCollector } = require('../dist/runtime/quotas/codex-grants');
const { QuotaCollectorRegistry, createQuotaCollectorRegistry } = require('../dist/runtime/quotas/registry');
const { SavedAccountQuotas } = require('../dist/runtime/quotas/saved-accounts');

const cli = join(__dirname, '../dist/runtime/cli.js');
const hour = 3600_000;

test('disabling a quota provider skips local and saved-account collection and discards an in-flight result', async t => {
  let enabled = false;
  const disabled = { provider: 'codex', status: 'unavailable', disabled: true };
  const available = { provider: 'codex', status: 'available', windows: [] };
  const profile = t.mock.fn(async () => ({ snapshot: available, history: [] }));
  const onProvider = t.mock.fn(async () => {});
  const onProfile = t.mock.fn();
  let resolveAccounts;
  const accounts = new Promise(resolve => { resolveAccounts = resolve; });
  const refreshSet = t.mock.fn(async () => ({ active: Promise.resolve(undefined), accounts }));
  const registry = new QuotaCollectorRegistry({ codex: { collectWithHistory: profile } }, undefined, { codex: { refreshSet } },
    () => enabled);

  const first = await registry.collectWithSavedAccounts(true, onProfile, onProvider);
  assert.deepEqual(first, { profiles: { codex: disabled }, accounts: [] });
  assert.equal(profile.mock.callCount(), 0);
  assert.equal(refreshSet.mock.callCount(), 0);
  assert.equal(registry.savedAccounts('codex'), undefined);

  enabled = true;
  const afterDisable = await registry.collectWithSavedAccounts(true, snapshot => {
    if (snapshot !== available) return;
    enabled = false;
    resolveAccounts([{ provider: 'codex', accountId: 'fixture' }]);
  }, onProvider);
  assert.deepEqual(afterDisable, first);
  assert.deepEqual(onProvider.mock.calls.map(call => call.arguments), [[disabled, []], [disabled, []]]);
});

test('saved quota history follows the configured profile, runtime home, and clock', async t => {
  const root = await tempDirectory(t, 'AgentDeck quota scope ');
  const ambient = join(root, 'ambient');
  const home = join(root, 'configured');
  const profile = join(root, 'provider');
  const now = Date.parse('2000-01-01T10:00:00Z');
  const accountId = 'fixture-account';
  withEnvOverrides(t, { AGENTDECK_HOME: ambient, CODEX_HOME: join(root, 'other profile') });
  const vaults = new AccountVaultRegistry([{
    provider: 'codex',
    list: async () => ({ accounts: [{ accountId, label: 'Fixture', isActive: false }] }),
    readQuotaCredential: async () => undefined,
  }]);
  const codex = new CodexQuotaCollector({ home, profile, clock: () => now });
  t.mock.method(codex, 'readSaved', async () => ({
    source: 'oauth-api',
    snapshot: { provider: 'codex', status: 'available', observedAt: new Date(now).toISOString(),
      windows: [{ kind: 'primary', usedPercent: 42, durationMinutes: 300, resetsAt: new Date(now + hour).toISOString() }] },
  }));
  const registry = createQuotaCollectorRegistry({ vaults, codex });
  const card = await registry.savedAccounts('codex').collect(accountId, true);
  assert.equal(card.profileHash, hash(profile));
  assert.equal((await registry.readAccountHistory(card))[0]?.usedPercent, 42);
  assert.equal((await readdir(join(home, 'quotas', 'history'))).length, 1);
  await assert.rejects(readdir(ambient), { code: 'ENOENT' });
});

test('saved quota refresh preserves recognized read codes and clears them after a retry', async t => {
  const home = await tempDirectory(t, 'AgentDeck saved quota read failure ');
  const accountId = 'fixture-account';
  const accounts = [{ accountId, label: 'Fixture', isActive: false }];
  const vault = {
    list: async () => ({ accounts }),
    readQuotaCredential: async () => { throw Object.assign(new Error('Cannot read private/workspace'), { code: 'EBUSY' }); },
  };
  const reader = {
    provider: 'claude',
    collectionOptions: { home },
    historyProfile: () => join(home, 'claude'),
    readSaved: async (_accountId, credential) => {
      await credential();
      return { snapshot: { provider: 'claude', status: 'auth-required' }, source: 'oauth-api' };
    },
  };
  const quotas = new SavedAccountQuotas(vault, reader);
  const [unreadable] = await quotas.collectAll(true);
  assert.equal(unreadable.status, 'unreadable');
  assert.deepEqual(unreadable.windows, []);
  assert.equal(unreadable.code, 'EBUSY');
  assert.equal(unreadable.hint, undefined);
  assert.doesNotMatch(JSON.stringify(unreadable), /private\/workspace/);

  t.mock.method(vault, 'readQuotaCredential', async () => undefined);
  const afterRetry = await quotas.collect(accountId, true);
  assert.equal(afterRetry.status, 'auth-required');
  assert.equal(afterRetry.code, undefined);
});

async function fixture(t) {
  const home = await tempDirectory(t, 'AgentDeck saved quota fixtures ');
  const env = fixtureEnvironment(home, {
    AGENTDECK_HOME: home, CODEX_HOME: join(home, 'codex'), CLAUDE_CONFIG_DIR: join(home, 'claude'),
    AGENTDECK_CODEX_RESET_GRANTS: '0', AGENTDECK_CLAUDE_USAGE_LIMITS: '0', AGENTDECK_TEST_REJECT_USAGE: '',
    AGENTDECK_TEST_LOW_QUOTA: '0',
  });
  await Promise.all([mkdir(env.CODEX_HOME), mkdir(env.CLAUDE_CONFIG_DIR)]);
  const preload = join(home, 'mock-usage.cjs');
  const trace = join(home, 'provider-requests.log');
  await writeFile(preload, `
    const assert = require('node:assert/strict');
    const { appendFileSync } = require('node:fs');
    globalThis.fetch = async (url, options) => {
      assert.equal(options.redirect, 'error');
      if (url === 'https://auth.openai.com/oauth/token') {
        assert.equal(options.method, 'POST');
        assert.equal(options.headers['Content-Type'], 'application/json');
        const body = JSON.parse(options.body);
        assert.equal(body.grant_type, 'refresh_token');
        assert.equal(body.client_id, 'app_EMoamEEZ73f0CkXaXp7hrann');
        const account = /^fixture-refresh-(first|expired|wrong)$/.exec(body.refresh_token)?.[1];
        assert.ok(account);
        appendFileSync(${JSON.stringify(trace)}, JSON.stringify(['auth.openai.com', '/oauth/token', account]) + '\\n');
        if (account === 'expired') throw new Error('fixture ambiguous refresh outcome');
        const auth = { chatgpt_account_id: 'provider-workspace-first', chatgpt_user_id: 'private-provider-user' };
        const jwt = claims => 'fixture.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
        return Response.json({ access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600, 'https://api.openai.com/auth': auth }),
          id_token: jwt({ 'https://api.openai.com/auth': auth }), refresh_token: 'fixture-refresh-replacement' });
      }
      assert.equal(options.method, 'GET');
      const bearer = options.headers.Authorization;
      const fixtureId = /^Bearer fixture-access-(first|second|rotated|expired)$/.exec(bearer)?.[1] ??
        (bearer.startsWith('Bearer fixture.') && options.headers['ChatGPT-Account-Id'] === 'provider-workspace-first' ? 'first' : undefined);
      assert.ok(fixtureId);
      const standard = { first: 24, second: 66, rotated: 78 }[fixtureId];
      assert.ok(standard, 'Expired credentials must never be sent');
      const low = process.env.AGENTDECK_TEST_LOW_QUOTA === '1';
      const used = low ? (fixtureId === 'first' ? 96 : 82) : standard;
      const futureReset = Date.now() + ${hour};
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

test('Codex quota refresh rotates opted-in inactive native sign-ins once and preserves the active file', async t => {
  const { home, env, run, trace, requests } = await fixture(t);
  const { CodexCredentialFile } = require('../dist/runtime/accounts/credentials');
  const { FileAccountVault } = require('../dist/runtime/accounts/vault');
  const vault = new FileAccountVault(new CodexCredentialFile(() => env.CODEX_HOME), home);
  const file = join(env.CODEX_HOME, 'auth.json');
  const jwt = claims => 'fixture.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
  const auth = id => JSON.stringify({ auth_mode: 'chatgpt', tokens: {
    account_id: 'provider-workspace-' + id, access_token: jwt({ exp: Math.floor(Date.now() / 1000) - 60 }),
    id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'provider-workspace-' + id,
      chatgpt_user_id: 'private-provider-user' } }),
    refresh_token: 'fixture-refresh-' + id,
    oauth_provenance: { issuer: 'https://auth.openai.com', client_id: 'app_EMoamEEZ73f0CkXaXp7hrann' },
  } });
  const save = async (id, bytes = auth(id)) => {
    await writeFile(file, bytes);
    return run(['accounts', 'import', 'codex'], 0);
  };
  const first = await save('first');
  const failed = await save('expired');
  const mismatched = await save('wrong');
  const active = auth('second');
  await save('second', active);
  const refresh = () => run(['quotas', 'codex', '--all-accounts', '--refresh']);
  assert.ok(refresh().every(card => card.status === 'auth-required'));
  await assert.rejects(readFile(trace, 'utf8'), { code: 'ENOENT' });
  await vault.updateAutoSwitchSettings({ enabled: false, weeklyRemainingThreshold: 5, fiveHourRemainingThreshold: null,
    lockDurationMinutes: 30, codexBackgroundTokenRefresh: true });
  const expected = ['available', 'auth-required', 'auth-required', 'auth-required'];
  assert.deepEqual(refresh().map(card => card.status), expected);
  assert.deepEqual(refresh().map(card => card.status), expected);
  const calls = await requests();
  assert.deepEqual(calls.filter(([host]) => host === 'auth.openai.com').map(row => row[2]).sort(), ['expired', 'first', 'wrong']);
  const saved = id => join(home, 'accounts', 'codex', 'secrets', id + '.json');
  assert.equal(JSON.parse(await readFile(saved(first.accountId), 'utf8')).tokens.refresh_token, 'fixture-refresh-replacement');
  assert.equal(JSON.parse(await readFile(saved(failed.accountId), 'utf8')).tokens.refresh_token, 'fixture-refresh-expired');
  assert.equal(JSON.parse(await readFile(saved(mismatched.accountId), 'utf8')).tokens.refresh_token, 'fixture-refresh-wrong');
  assert.equal(await readFile(file, 'utf8'), active);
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
  for (const entry of Object.values(cache.entries)) entry.checkedAt = Date.now() - 61_000;
  await writeFile(cachePath, JSON.stringify(cache));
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
  env.AGENTDECK_CLAUDE_USAGE_LIMITS = '1';
  const fresh = auth('first', Date.now() + hour).replace('fixture-access-first', 'fixture-access-rotated');
  assert.equal((await save('first', fresh)).accountId, first.accountId);
  const renewed = run(['quotas', 'claude', '--account', first.accountId, '--refresh']);
  assert.equal(renewed.windows[0].usedPercent, 78);
  assert.equal(await readFile(file, 'utf8'), fresh);
  await assertRedactedUsageFiles(home);
});

test('the saved quota CLI starts a detached watcher and records both resets for inactive accounts', async t => {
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
  const preload = join(home, 'watcher-fixture.cjs');
  const launches = join(home, 'watcher-launches.jsonl');
  await writeFile(preload, `
    const child = require('node:child_process');
    const { appendFileSync } = require('node:fs');
    const spawn = child.spawn;
    child.spawn = (node, args, options) => {
      if (args[1] !== 'watch-quota-resets') return spawn(node, args, options);
      appendFileSync(process.env.AGENTDECK_TEST_WATCHER_LAUNCHES, JSON.stringify({
        node, args, detached: options.detached, home: options.env.AGENTDECK_HOME, cwd: options.cwd,
        hasNodeOptions: Object.keys(options.env).some(key => key.toLowerCase() === 'node_options'),
      }) + '\\n');
      return { once() {}, unref() {} };
    };
  `);
  env.NODE_OPTIONS = `--require "${preload.replaceAll('\\', '/')}"`;
  env.AGENTDECK_TEST_WATCHER_LAUNCHES = launches;
  const cards = run(['quotas', 'codex', '--all-accounts', '--refresh']);
  assert.deepEqual(cards.map(card => card.isActive), [false, true]);
  assert.deepEqual((await readFile(launches, 'utf8')).trim().split('\n').map(line => JSON.parse(line)), [{
    node: process.execPath, args: [join(home, 'launcher.cjs'), 'watch-quota-resets'], detached: true, home,
    cwd: tmpdir(), hasNodeOptions: false,
  }]);

  // The installed watcher test covers the actual desktop process. Advance this fixture to its saved deadlines.
  await updateAlertSettings({ desktopEnabled: false }, home);
  const due = Math.max(...(await readQuotaResets(home)).map(entry => entry.resetsAt));
  await processDueQuotaResets(home, due);
  await processDueQuotaResets(home, due + 100);
  const { history } = await readAlerts(home);
  assert.deepEqual(history.map(row => [row.event.accountId, row.event.window, row.delivery]).sort(), [
    [inactive.accountId, 'five-hour', 'disabled'], [inactive.accountId, 'weekly', 'disabled'],
    [active.accountId, 'five-hour', 'disabled'], [active.accountId, 'weekly', 'disabled'],
  ].sort());
  assert.ok(history.filter(row => row.event.accountId === inactive.accountId).every(row => row.event.accountLabel === 'Work [email]'));
  assert.equal(new Set(history.map(row => row.id)).size, 4);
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
