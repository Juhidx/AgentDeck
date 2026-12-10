const assert = require('node:assert/strict');
const { eventually, fixtureEnvironment, tempDirectory } = require('./helpers/fixture.cjs');
const { execFile, spawnSync } = require('node:child_process');
const { access, mkdir, readdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout } = require('node:timers/promises');
const { promisify } = require('node:util');
const { CopilotAnalyticsCollector, UsageAnalyticsCoordinator, UsageAnalyticsRegistry } = require('../dist/runtime/analytics');
const { storeEvent } = require('../dist/runtime/event-store');
const { CopilotAuth, readLocalCopilotToken } = require('../dist/runtime/quotas/copilot-auth');
const { CopilotQuotaCollector, normalizeCopilotQuota } = require('../dist/runtime/quotas/copilot');
const { CopilotPremiumHistory } = require('../dist/runtime/quotas/copilot-history');
const { QuotaCollectorRegistry } = require('../dist/runtime/quotas/registry');

const now = Date.UTC(2026, 11, 1, 8);
const unavailable = { provider: 'copilot', status: 'unavailable' };
const authRequired = { provider: 'copilot', status: 'auth-required' };
const premium = { entitlement: 300, remaining: 210, percent_remaining: 70 };
const response = { quota_reset_date_utc: '2027-01-01T00:00:00Z', quota_snapshots: { premium_interactions: premium } };
const cli = join(__dirname, '../dist/runtime/cli.js');
const runAsync = promisify(execFile);

async function temporaryQuotaHome(t) {
  const home = await tempDirectory(t, 'agentdeck-copilot-cache-');
  return home;
}

test('Copilot normalizes Premium counts and reset times without returning account data', () => {
  const account = { ...response, login: 'fixture-private-login' };
  assert.deepEqual(normalizeCopilotQuota(account, now), {
    provider: 'copilot', status: 'available', observedAt: '2026-12-01T08:00:00.000Z',
    premium: { used: 90, limit: 300, unit: 'requests' },
    windows: [{ kind: 'primary', usedPercent: 30, durationMinutes: null, resetsAt: '2027-01-01T00:00:00.000Z' }],
  });
  const creditQuota = normalizeCopilotQuota({ ...account, token_based_billing: true, quota_snapshots: {
    premium_interactions: { entitlement: '100', quota_remaining: '57.5', credits_used: 120, has_quota: false,
      percent_remaining: 57.5, quota_reset_at: Date.UTC(2026, 11, 31) / 1000 },
  } }, now);
  assert.deepEqual(creditQuota.premium, { used: 42.5, limit: 100, unit: 'credits' });
  assert.equal(creditQuota.windows[0].usedPercent, 42.5);
  assert.equal(creditQuota.windows[0].resetsAt, '2026-12-31T00:00:00.000Z');
});

test('Copilot preserves a date-only reset and reports incomplete or unlimited quotas honestly', () => {
  const snapshot = normalizeCopilotQuota({
    quota_reset_date_utc: 'unknown', quota_reset_date: '2027-01-01',
    quota_snapshots: { premium_interactions: { entitlement: 100, percent_remaining: 0 } },
  }, now);
  assert.deepEqual(snapshot.premium, { used: null, limit: 100, unit: 'requests', resetDate: '2027-01-01' });
  assert.equal(snapshot.windows[0].usedPercent, 100);
  assert.equal(snapshot.windows[0].resetsAt, null);
  assert.deepEqual(normalizeCopilotQuota({ quota_snapshots: { premium_interactions: { ...premium, unlimited: true } } }, now), unavailable);
  assert.deepEqual(normalizeCopilotQuota({ quota_snapshots: { premium_interactions: { entitlement: 0, percent_remaining: 100 } } }, now), unavailable);
  assert.deepEqual(normalizeCopilotQuota({ quota_snapshots: { premium_interactions: { entitlement: 'x', percent_remaining: 70 } } }, now), unavailable);
  assert.deepEqual(normalizeCopilotQuota({ quota_snapshots: { chat: premium } }, now), unavailable);
});

test('credentials are resolved in order and fallback files are scoped to a single GitHub.com account', async t => {
  const calls = [];
  const auth = new CopilotAuth([
    async () => { calls.push('editor'); throw new Error('test auth failure'); },
    async () => { calls.push('gh'); return ' fixture-gh '; },
    async () => { calls.push('local'); return 'fixture-local'; },
  ]);
  assert.equal(await auth.token(), 'fixture-gh');
  assert.deepEqual(calls, ['editor', 'gh']);
  const editor = new CopilotAuth([async () => 'fixture-editor', async () => assert.fail('Editor sign-in should win')]);
  assert.equal(await editor.token(), 'fixture-editor');

  const root = await tempDirectory(t, 'agentdeck-copilot-auth-');
  const config = join(root, 'github-copilot');
  await mkdir(config);
  const apps = join(config, 'apps.json');
  await writeFile(apps, JSON.stringify({
    'enterprise.example': { oauth_token: 'enterprise-token' },
    'github.com:Iv1.fixture': { oauth_token: 'fixture-local' },
  }));
  assert.equal(await readLocalCopilotToken([root]), 'fixture-local');
  await writeFile(apps, JSON.stringify({
    'github.com:Iv1.a': { oauth_token: 'one' }, 'github.com:Iv1.b': { oauth_token: 'two' },
  }));
  assert.equal(await readLocalCopilotToken([root]), undefined);
  await writeFile(apps, 'invalid');
  await writeFile(join(config, 'hosts.json'), JSON.stringify({ 'github.com': { oauth_token: 'fixture-legacy' } }));
  assert.equal(await readLocalCopilotToken([root]), 'fixture-legacy');
});

test('background and manual refreshes share only the active credential and refresh across resets', async t => {
  let time = now;
  let token = 'fixture-first';
  const calls = [];
  const options = {
    home: await temporaryQuotaHome(t), clock: () => time, auth: new CopilotAuth([async () => token]),
    request: async (url, options) => {
      assert.equal(url, 'https://api.github.com/copilot_internal/user');
      assert.equal(options.redirect, 'error');
      assert.equal(options.signal.aborted, false);
      calls.push(options.headers.Authorization);
      return Response.json({ ...response, quota_reset_date_utc: new Date(now + 1000).toISOString() });
    },
  };
  const collector = new CopilotQuotaCollector(options);
  const secondWindow = new CopilotQuotaCollector(options);
  assert.equal((await collector.collect()).status, 'available');
  assert.equal((await secondWindow.collect()).status, 'available');
  time += 600;
  await collector.collect(true);
  time += 400;
  await collector.collect();
  token = 'fixture-second';
  await secondWindow.collect();
  token = 'fixture-first';
  await secondWindow.collect();
  token = undefined;
  assert.deepEqual(await collector.collect(), authRequired);
  assert.deepEqual(calls, ['Bearer fixture-first', 'Bearer fixture-first', 'Bearer fixture-first', 'Bearer fixture-second']);
});

test('disabled and signed-out collection sends no request', async t => {
  let enabled = false;
  let authCalls = 0;
  let requests = 0;
  const collector = new CopilotQuotaCollector({
    home: await temporaryQuotaHome(t), enabled: () => enabled, auth: new CopilotAuth([async () => { authCalls++; }]),
    request: async () => { requests++; return Response.json(response); },
  });
  assert.deepEqual(await collector.collect(), { ...unavailable, disabled: true });
  assert.equal(authCalls, 0);
  enabled = true;
  assert.deepEqual(await collector.collect(), authRequired);
  assert.equal(authCalls, 1);
  assert.equal(requests, 0);
});

test('Copilot analytics reads separate local Premium trends and observed sessions without authentication', async t => {
  const home = await temporaryQuotaHome(t);
  let time = now;
  let credential = 'fixture-first';
  let requests = 0;
  const replies = [
    { quota_reset_date: '2027-01-01', quota_snapshots: {
      premium_interactions: { entitlement: 100, percent_remaining: 80 },
    } },
    response,
    { ...response, token_based_billing: true },
  ];
  const collector = new CopilotQuotaCollector({
    home, clock: () => time, auth: new CopilotAuth([async () => credential]),
    request: async () => { requests++; return Response.json({ ...replies.shift(), login: 'private-login' }); },
  });
  const history = new CopilotPremiumHistory(home, () => time);
  const coordinator = new UsageAnalyticsCoordinator(new UsageAnalyticsRegistry([new CopilotAnalyticsCollector(home, history)]));
  t.after(() => coordinator.dispose());
  assert.deepEqual((await coordinator.refresh('copilot')).quotaHistory.series, []);
  await collector.collect();
  await collector.collect();
  time += 600;
  await collector.collect(true);
  time += 600;
  credential = 'fixture-second';
  await collector.collect();
  credential = undefined;
  assert.equal((await collector.collect()).status, 'auth-required');
  const occurredAt = new Date().toISOString();
  for (const [provider, sessionId, kind] of [
    ['copilot', 'private-job', 'agent.needsInput'],
    ['copilot', 'private-job', 'agent.finished'],
    ['copilot', 'private-other-job', 'agent.finished'],
    ['codex', 'unrelated', 'agent.finished'],
  ]) await storeEvent({ provider, sessionId, kind, occurredAt, sourceEvent: 'RelayNotify' }, home);

  const snapshot = await coordinator.refresh('copilot');
  assert.equal(requests, 3);
  assert.equal(snapshot.capabilities.quotaHistory, true);
  assert.equal(snapshot.capabilities.tokens, false);
  assert.equal(snapshot.capabilities.costs, false);
  assert.equal(snapshot.buckets, undefined);
  assert.equal(snapshot.apiEquivalentCost, undefined);
  assert.deepEqual(snapshot.activity, { sessions: 2 });
  assert.deepEqual(snapshot.quotaHistory, { kind: 'copilot-premium', series: [
    [{ observedAt: new Date(now + 1200).toISOString(), used: 90, limit: 300, unit: 'credits', usedPercent: 30,
      resetsAt: '2027-01-01T00:00:00.000Z' }],
    [{ observedAt: new Date(now).toISOString(), used: null, limit: 100, unit: 'requests', usedPercent: 20,
      resetsAt: null, resetDate: '2027-01-01' },
    { observedAt: new Date(now + 600).toISOString(), used: 90, limit: 300, unit: 'requests', usedPercent: 30,
      resetsAt: '2027-01-01T00:00:00.000Z' }],
  ] });
  const storedPath = join(home, 'quotas', 'history', 'copilot-premium.json');
  assert.doesNotMatch(await readFile(storedPath, 'utf8'), /fixture-first|fixture-second|private-login/);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-job|private-other-job|[a-f0-9]{64}/);
});

test('Copilot Premium history keeps bounded daily evidence and recovers after malformed storage', async t => {
  const home = await temporaryQuotaHome(t);
  const history = new CopilotPremiumHistory(home, () => now);
  const directory = join(home, 'quotas', 'history');
  const path = join(directory, 'copilot-premium.json');
  const scope = 'a'.repeat(64);
  const day = 86_400_000;
  const observation = time => ({
    observedAt: new Date(time).toISOString(), used: 90, limit: 300, unit: 'requests', usedPercent: 30, resetsAt: null,
  });
  await mkdir(directory, { recursive: true });
  const dense = Array.from({ length: 270 }, (_, index) => observation(now - index * 1000));
  await writeFile(path, JSON.stringify({ schemaVersion: 1, series: {
    [scope]: [observation(now - 181 * day), observation(now - 100 * day), observation(now - 100 * day + 1000), ...dense],
  } }));
  const [retained] = await history.read();
  assert.equal(retained.length, 258);
  assert.deepEqual(retained[0], observation(now - 100 * day + 1000));
  assert.deepEqual(retained.slice(-2), [observation(now - 1000), observation(now)]);
  await writeFile(path, 'malformed history');
  assert.deepEqual(await history.read(), []);
  assert.equal(await readFile(path, 'utf8'), 'malformed history');
  await history.record(scope, normalizeCopilotQuota(response, now));
  assert.equal((await history.read())[0].length, 1);
  assert.equal((await readdir(directory)).filter(name => name.includes('.corrupt-')).length, 1);
});

test('Copilot maps request failures and shares the rate-limit cooldown across instances', async t => {
  let time = now;
  const replies = [
    new Response(null, { status: 401 }),
    new Response(null, { status: 403, headers: { 'Retry-After': '60' } }),
    new Response('broken'),
    new Response('x'.repeat(257 * 1024)),
    new Response(null, { status: 404 }),
    Response.json(response),
  ];
  const options = {
    home: await temporaryQuotaHome(t), clock: () => time, auth: new CopilotAuth([async () => 'fixture-token']),
    request: async () => replies.shift(),
  };
  const collector = new CopilotQuotaCollector(options);
  assert.deepEqual(await collector.collect(), authRequired);
  time += 500;
  assert.deepEqual(await collector.collect(true), unavailable);
  time += 59_999;
  assert.deepEqual(await new CopilotQuotaCollector(options).collect(true), unavailable);
  assert.equal(replies.length, 4);
  for (const delay of [1, 500, 500]) {
    time += delay;
    assert.deepEqual(await collector.collect(true), unavailable);
  }
  time += 500;
  assert.equal((await collector.collect(true)).status, 'available');
});

test('Copilot bounds stored credential slots and replaces a corrupt cache', async t => {
  const home = await temporaryQuotaHome(t);
  let time = now;
  let token = 'fixture-0';
  let requests = 0;
  const collector = new CopilotQuotaCollector({
    home, clock: () => time, auth: new CopilotAuth([async () => token]),
    request: async () => { requests++; return Response.json({ ...response, login: 'private-account' }); },
  });
  for (let index = 0; index < 10; index++) {
    time++;
    token = `fixture-${index}`;
    assert.equal((await collector.collect()).status, 'available');
  }
  const directory = join(home, 'quotas');
  const name = (await readdir(directory)).find(entry => /^copilot-[a-f0-9]{64}\.json$/.test(entry));
  const file = join(directory, name);
  const stored = await readFile(file, 'utf8');
  assert.doesNotMatch(stored, /fixture-|private-account/);
  assert.equal(Object.keys(JSON.parse(stored).entries).length, 8);
  const series = await new CopilotPremiumHistory(home, () => time).read();
  assert.equal(series.length, 8);
  assert.equal(series.at(-1)[0].observedAt, new Date(now + 3).toISOString());

  await writeFile(file, 'corrupt cache');
  assert.equal((await collector.collect()).status, 'available');
  assert.equal(requests, 11);
  assert.equal(Object.keys(JSON.parse(await readFile(file, 'utf8')).entries).length, 1);
  const copies = (await readdir(directory)).filter(entry => entry.startsWith(`${name}.corrupt-`));
  assert.equal(copies.length, 1);
  assert.equal(await readFile(join(directory, copies[0]), 'utf8'), 'corrupt cache');
});

test('the registry isolates provider failures and refreshes the available providers together', async () => {
  const failures = [];
  const calls = [];
  let releaseClaude;
  const slowClaude = new Promise(resolve => { releaseClaude = resolve; });
  const adapter = (collect, history = []) => ({
    collect,
    collectWithHistory: async force => ({ snapshot: await collect(force), history }),
  });
  const sample = { kind: 'primary', usedPercent: 42, durationMinutes: 300, resetsAt: 600_000, observedAt: 0 };
  const registry = new QuotaCollectorRegistry({
    codex: adapter(async () => { throw Object.assign(new Error('Cannot read private/workspace'), { code: 'EACCES' }); }),
    claude: adapter(async force => {
      calls.push(force);
      await slowClaude;
      return { provider: 'claude', status: 'no-data' };
    }, [sample]),
    copilot: adapter(async () => authRequired),
    antigravity: adapter(async () => ({ provider: 'antigravity', status: 'unavailable' })),
  }, provider => failures.push(provider));
  assert.equal(registry.has('toString'), false);
  const observed = new Map();
  const completed = new Map();
  const refresh = registry.collectWithSavedAccounts(true,
    (snapshot, history) => observed.set(snapshot.provider, history),
    async (snapshot, cards) => { completed.set(snapshot.provider, { snapshot, cards }); });
  try {
    assert.deepEqual(await eventually(() => completed.get('copilot')), { snapshot: authRequired, cards: [] });
    assert.equal(completed.has('claude'), false);
  } finally {
    releaseClaude();
  }
  const { profiles, accounts } = await refresh;
  assert.deepEqual(profiles, {
    codex: { provider: 'codex', status: 'unreadable', code: 'EACCES' },
    claude: { provider: 'claude', status: 'no-data' }, copilot: authRequired,
    antigravity: { provider: 'antigravity', status: 'unavailable' },
  });
  assert.deepEqual(accounts, []);
  assert.deepEqual(observed.get('claude'), [sample]);
  assert.deepEqual(observed.get('codex'), []);
  assert.deepEqual(failures, ['codex']);
  assert.deepEqual(calls, [true]);
});

test('the standalone quota command resolves gh and local auth and prints only normalized data', async t => {
  const root = await tempDirectory(t, 'agentdeck-copilot-cli-');
  const local = join(root, 'github-copilot');
  const gh = join(root, 'gh');
  await mkdir(local);
  await mkdir(gh);
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !['GH_TOKEN', 'GITHUB_TOKEN', 'NODE_OPTIONS'].includes(name.toUpperCase())));
  Object.assign(env, { GH_CONFIG_DIR: gh, AGENTDECK_HOME: join(root, 'agentdeck'), XDG_CONFIG_HOME: root, LOCALAPPDATA: root });
  const preload = join(root, 'fetch.cjs');
  await writeFile(preload, `
  const assert = require('node:assert/strict');
  require('node:child_process').execFile = (file, args, options, callback) => {
    assert.match(file, /^gh(?:\\.exe)?$/);
    assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com', '--no-refresh']);
    assert.equal(options.env.GH_PROMPT_DISABLED, '1');
    const token = process.env.AGENTDECK_TEST_GH_TOKEN;
    callback(token ? null : new Error('No fixture gh account'), token ?? '');
  };
  global.fetch = async (url, options) => {
    assert.equal(url, 'https://api.github.com/copilot_internal/user');
    const expected = process.env.AGENTDECK_TEST_GH_TOKEN ?? 'fixture-local';
    assert.equal(options.headers.Authorization, 'Bearer ' + expected);
    return Response.json(${JSON.stringify({ ...response, login: 'fixture-private-login' })});
  };`);
  const run = () => spawnSync(process.execPath, ['--require', preload, cli, 'quotas', 'copilot', '--refresh'],
    { env, encoding: 'utf8', timeout: 10_000 });
  const signedOut = run();
  assert.equal(signedOut.status, 0, signedOut.stderr);
  assert.deepEqual(JSON.parse(signedOut.stdout), authRequired);
  await writeFile(join(local, 'hosts.json'), JSON.stringify({ 'github.com': { oauth_token: 'fixture-local' } }));
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout).premium, { used: 90, limit: 300, unit: 'requests' });
  assert.doesNotMatch(result.stdout, /fixture-local|fixture-private-login/);
  env.AGENTDECK_TEST_GH_TOKEN = 'fixture-gh';
  const fromGh = run();
  assert.equal(fromGh.status, 0, fromGh.stderr);
  assert.equal(fromGh.stderr, '');
  assert.deepEqual(JSON.parse(fromGh.stdout).premium, { used: 90, limit: 300, unit: 'requests' });
  assert.doesNotMatch(fromGh.stdout, /fixture-gh|fixture-private-login/);
});

test('overlapping standalone Copilot refreshes issue one request across processes', async t => {
  const root = await temporaryQuotaHome(t);
  const preload = join(root, 'fetch.cjs');
  const requests = join(root, 'requests.log');
  const secondReady = join(root, 'second-ready');
  const release = join(root, 'release');
  await writeFile(preload, `
    const { appendFile, access, writeFile } = require('node:fs/promises');
    const { setTimeout } = require('node:timers/promises');
    require('node:child_process').execFile = async (file, args, options, callback) => {
      if (process.env.AGENTDECK_FIXTURE_CHILD === 'second') await writeFile(${JSON.stringify(secondReady)}, '');
      callback(null, 'fixture-shared-token');
    };
    global.fetch = async () => {
      await appendFile(${JSON.stringify(requests)}, process.env.AGENTDECK_FIXTURE_CHILD + '\\n');
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (await access(${JSON.stringify(release)}).then(() => true, () => false)) break;
        await setTimeout(10);
      }
      return Response.json(${JSON.stringify(response)});
    };
  `);
  const start = child => runAsync(process.execPath, ['--require', preload, cli, 'quotas', 'copilot', '--refresh'], {
    env: fixtureEnvironment(root, { AGENTDECK_HOME: root, AGENTDECK_FIXTURE_CHILD: child }),
    timeout: 10_000,
  });
  const children = [start('first')];
  try {
    await waitForFile(requests);
    children.push(start('second'));
    await waitForFile(secondReady);
    await writeFile(release, '');
    const results = await Promise.all(children);
    assert.ok(results.every(result => result.stderr === ''));
    const [first, second] = results.map(result => JSON.parse(result.stdout));
    assert.equal(first.status, 'available');
    assert.deepEqual(second, first);
    assert.equal((await readFile(requests, 'utf8')).trim(), 'first');
  } finally {
    await writeFile(release, '');
    await Promise.allSettled(children);
  }
});

async function waitForFile(path) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (await access(path).then(() => true, () => false)) return;
    await setTimeout(15);
  }
  assert.fail('Timed out waiting for the fixture process');
}
