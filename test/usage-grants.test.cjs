const assert = require('node:assert/strict');
const { fixtureEnvironment, tempDirectory, withEnvOverrides } = require('./helpers/fixture.cjs');
const { spawnSync } = require('node:child_process');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { test } = require('node:test');
const { ClaudeQuotaCollector, normalizeClaudeUsage } = require('../dist/runtime/quotas/claude');
const { CodexQuotaCollector, normalizeCodexGrants } = require('../dist/runtime/quotas/codex-grants');
const { claudeUsageUrl, curlClaudeUsage, parseCurlUsage } =
  require('../dist/runtime/quotas/claude-transport');
const { readClaudeCredentials } = require('../dist/runtime/sources/claude-source');
const { claudeHome, claudeHomes, useClaudeKeychain } = require('../dist/runtime/paths');
const { readHttpJson, readHttpText, retryAfterDelay } = require('../dist/runtime/http');
const { fetchUsage } = require('../dist/runtime/quotas/provider-usage');

const now = Date.parse('2026-12-01T10:00:00Z');
const hour = 3600_000;
const iso = value => new Date(value).toISOString();
const codexToken = 'fixture-chatgpt-access';
const claudeToken = 'fixture-claude-access';

test('Claude profile discovery trims overrides and keeps the existing default primary', async t => {
  const home = await tempDirectory(t, 'AgentDeck Claude homes ');
  const first = join(home, 'first profile');
  const second = join(home, 'second profile');
  const xdg = join(home, 'xdg config');
  const override = ` ${first} , , ${second} , ${first} `;
  assert.deepEqual(claudeHomes({ CLAUDE_CONFIG_DIR: override }, home), [first, second]);
  const caseVariants = { CLAUDE_CONFIG_DIR: `${first},${first.toUpperCase()},${second}` };
  for (const platform of ['win32', 'darwin']) {
    assert.deepEqual(claudeHomes(caseVariants, home, platform), [first, second]);
  }
  assert.deepEqual(claudeHomes(caseVariants, home, 'linux'), [first, first.toUpperCase(), second]);
  assert.deepEqual(claudeHomes({ CLAUDE_CONFIG_DIR: '  ', XDG_CONFIG_HOME: ` ${xdg} ` }, home),
    [join(home, '.claude'), join(xdg, 'claude')]);
  assert.deepEqual(claudeHomes({ XDG_CONFIG_HOME: ' relative-config ' }, home),
    [join(home, '.claude'), join(home, '.config', 'claude')]);
  withEnvOverrides(t, { CLAUDE_CONFIG_DIR: override });
  assert.equal(claudeHome(), first);
});

test('the common HTTP reader cancels oversized responses and parses Retry-After formats', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('12345')); },
    cancel() { cancelled = true; },
  }));
  assert.equal(await readHttpText(response, 4), undefined);
  assert.equal(cancelled, true);
  assert.deepEqual(await readHttpJson(Response.json({ fixture: 42 })), { fixture: 42 });
  assert.equal(retryAfterDelay('45', now), 45_000);
  assert.equal(retryAfterDelay(' 2030 ', now), 2_030_000);
  assert.equal(retryAfterDelay(new Date(now + 90_000).toUTCString(), now), 90_000);
  assert.equal(retryAfterDelay('invalid', now), undefined);
});

test('the default usage timeout covers a stalled response body', { timeout: 12_000 }, async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.write('{"usage":');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}/usage`;
    assert.deepEqual(await fetchUsage(url, {}), { status: 0 });
    assert.equal(requests, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

async function fixture(t) {
  const home = await tempDirectory(t, 'agentdeck-usage-grants-');
  const codex = join(home, 'codex');
  const claude = join(home, 'claude');
  await Promise.all([mkdir(codex), mkdir(claude)]);
  const codexFile = join(codex, 'auth.json');
  const claudeFile = join(claude, '.credentials.json');
  const codexAuth = JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'fixture-account', access_token: codexToken, refresh_token: 'fixture-refresh' } });
  const claudeAuth = JSON.stringify({ claudeAiOauth: { accessToken: claudeToken, refreshToken: 'fixture-refresh', expiresAt: Date.now() + 8 * hour } });
  await Promise.all([writeFile(codexFile, codexAuth), writeFile(claudeFile, claudeAuth)]);
  return { home, codex, claude, codexFile, claudeFile, codexAuth, claudeAuth };
}

test('Codex grants include only available credits in expiration order', () => {
  const grants = normalizeCodexGrants({ credits: [
    { id: 'later', status: 'available', reset_type: 'codex_rate_limits', expires_at: (now + hour * 2) / 1000 },
    { id: 'spare', status: 'available', title: 'private label' },
    { id: 'earlier', status: 'available', reset_type: 'codex_rate_limits', expires_at: iso(now + hour) },
    { id: 'earlier', status: 'available', expires_at: iso(now + hour) },
    { id: 'expired', status: 'available', expires_at: iso(now) },
    { status: 'consumed', expires_at: iso(now + hour) },
    { status: 'available', granted_at: iso(now + hour) },
  ] }, now);
  assert.deepEqual(grants, [
    { kind: 'full', expiresAt: iso(now + hour), count: 1 },
    { kind: 'full', expiresAt: iso(now + hour * 2), count: 1 },
    { kind: 'other', expiresAt: null, count: 1 },
  ]);
});

test('Codex uses a read-only request and hides expired or disabled cached grants', async t => {
  const { home, codex, codexFile, codexAuth } = await fixture(t);
  let enabled = false;
  let time = now;
  let requests = 0;
  const collector = new CodexQuotaCollector({
    enabled: () => enabled, profile: codex, home, clock: () => time,
    request: async (url, options) => {
      assert.equal(url, 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits');
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer ' + codexToken);
      assert.equal(options.headers['ChatGPT-Account-Id'], 'fixture-account');
      requests++;
      return Response.json({ credits: [{ status: 'available', reset_type: 'codex_rate_limits', expires_at: iso(now + 1000) }] });
    },
  });
  assert.equal((await collector.readGrants()).status, 'no-data');
  assert.equal(requests, 0);
  enabled = true;
  assert.equal((await collector.readGrants()).resetGrants[0].kind, 'full');
  time += 1000;
  assert.equal((await collector.readGrants()).status, 'no-data');
  assert.equal(requests, 1);
  enabled = false;
  assert.equal((await collector.readGrants()).status, 'no-data');
  assert.equal(requests, 1);
  assert.equal(await readFile(codexFile, 'utf8'), codexAuth);
});

test('Claude normalizes usage and counts only active grants', () => {
  const snapshot = normalizeClaudeUsage({
    five_hour: { utilization: 32, resets_at: (now + hour) / 1000 },
    seven_day: { utilization: 45, resets_at: now + hour * 5 },
    cedar_ember: { eligible: true, grants: [
      { type: 'weekly', resets_left: 2, ends_at: iso(now + hour * 2) },
      { type: 'session', resets_left: 1, starts_at: iso(now - hour), ends_at: iso(now + hour) },
      { type: 'full', resets_left: 1, starts_at: iso(now + hour) },
      { type: 'full', resets_left: 1, paused: true },
      { type: 'full', resets_left: 0 },
    ] },
  }, now);
  assert.deepEqual(snapshot.windows.map(value => [value.usedPercent, value.resetsAt]), [[32, iso(now + hour)], [45, iso(now + hour * 5)]]);
  assert.deepEqual(snapshot.resetGrants, [{ kind: 'five-hour', expiresAt: iso(now + hour), count: 1 },
    { kind: 'weekly', expiresAt: iso(now + hour * 2), count: 2 }]);
});

test('Claude retries a transport rejection through curl and scopes Keychain to the default profile', async t => {
  const { home, claude, claudeFile, claudeAuth } = await fixture(t);
  let rejectTransport = true;
  let curls = 0;
  const options = {
    profile: claude, home, enabled: () => true,
    request: async () => rejectTransport ? new Response('Request not allowed', { status: 403 }) :
      Response.json({ error: { type: 'permission_error' } }, { status: 403 }),
    curl: async (url, headers, signal) => {
      assert.equal(url, 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1');
      assert.equal(headers.Authorization, 'Bearer ' + claudeToken);
      assert.ok(signal instanceof AbortSignal && !signal.aborted);
      curls++;
      return { status: 200, data: { five_hour: { utilization: 57 } } };
    },
  };
  assert.equal((await new ClaudeQuotaCollector(options).collect()).windows[0].usedPercent, 57);
  rejectTransport = false;
  const clock = () => Date.now() + 301_000;
  assert.deepEqual(await new ClaudeQuotaCollector({ ...options, clock }).collect(), { provider: 'claude', status: 'no-data' });
  assert.equal(curls, 1);
  assert.equal(await readFile(claudeFile, 'utf8'), claudeAuth);
  assert.equal(useClaudeKeychain(join(home, '.claude'), 'darwin', home), true);
  assert.equal(useClaudeKeychain(claude, 'darwin', home), false);
  assert.equal(useClaudeKeychain(join(home, '.claude'), 'win32', home), false);
});

test('Claude prefers a usable default-profile Keychain entry and honors curl rate limits and cancellation', async t => {
  const home = await tempDirectory(t, 'AgentDeck Claude transport ');
  const profile = join(home, '.claude');
  await mkdir(profile);
  const credential = accessToken => ({ claudeAiOauth: { accessToken, expiresAt: now + hour } });
  const file = credential('fixture-file-credential');
  const keychain = credential('fixture-keychain-credential');
  await writeFile(join(profile, '.credentials.json'), JSON.stringify(file));
  const options = { home, platform: 'darwin', clock: () => now, readKeychain: async () => keychain };
  assert.equal(useClaudeKeychain(join(home, '.CLAUDE'), 'darwin', home), true);
  assert.deepEqual(await readClaudeCredentials(profile, options), keychain);
  assert.deepEqual(await readClaudeCredentials(profile, { ...options, readKeychain: async () => ({}) }), file);
  assert.deepEqual(parseCurlUsage('{"error":"rate limited"}\n429\n45'),
    { status: 429, retryAfter: '45', data: { error: 'rate limited' } });
  assert.deepEqual(parseCurlUsage('{}\n200\n'), { status: 200, data: {} });
  assert.deepEqual(await curlClaudeUsage(claudeUsageUrl, {}, AbortSignal.abort()), { status: 0 });
});

test('the CLI makes no credential-backed requests by default and merges opted-in quota readings', async t => {
  const { home, claude, codex, codexFile, claudeFile, codexAuth, claudeAuth } = await fixture(t);
  const trace = join(home, 'requests.log');
  const preload = join(home, 'fetch.cjs');
  const env = fixtureEnvironment(home, {
    AGENTDECK_HOME: home, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude, ANTIGRAVITY_HOME: join(home, 'agy'),
    AGENTDECK_CODEX_RESET_GRANTS: '0', AGENTDECK_CLAUDE_USAGE_LIMITS: '0',
  });
  await writeFile(preload, `
    global.fetch = async (url, options) => {
      const assert = require('node:assert/strict');
      const { appendFileSync } = require('node:fs');
      appendFileSync(${JSON.stringify(trace)}, new URL(url).hostname + '\\n');
      assert.equal(options.method, 'GET');
      const expiration = new Date(Date.now() + 3600000).toISOString();
      if (url === 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits') {
        assert.equal(options.headers.Authorization, 'Bearer fixture-chatgpt-access');
        return Response.json({ credits: [{ status: 'available', reset_type: 'codex_rate_limits', expires_at: expiration }] });
      }
      assert.equal(url, 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1');
      assert.equal(options.headers.Authorization, 'Bearer fixture-claude-access');
      return Response.json({ five_hour: { utilization: 47, resets_at: expiration },
        cedar_ember: { eligible: true, grants: [{ type: 'session', resets_left: 1, ends_at: expiration }] } });
    };
  `);
  const cli = join(__dirname, '../dist/runtime/cli.js');
  function run(args, input) {
    const result = spawnSync(process.execPath, ['--require', preload, cli, ...args], { env, input, encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  run(['claude-statusline'], JSON.stringify({ context_window: { used_percentage: 13, context_window_size: 200000 } }));
  assert.equal(JSON.parse(run(['quotas'])).status, 'no-data');
  assert.equal(JSON.parse(run(['quotas', 'claude'])).context.usedPercent, 13);
  await assert.rejects(readFile(trace, 'utf8'), { code: 'ENOENT' });
  env.AGENTDECK_CODEX_RESET_GRANTS = '1';
  env.AGENTDECK_CLAUDE_USAGE_LIMITS = '1';
  assert.equal(JSON.parse(run(['quotas'])).resetGrants[0].kind, 'full');
  const usage = JSON.parse(run(['quotas', 'claude', '--refresh']));
  assert.equal(usage.windows[0].usedPercent, 47);
  assert.equal(usage.resetGrants[0].kind, 'five-hour');
  assert.equal(usage.context.usedPercent, 13);
  assert.deepEqual((await readFile(trace, 'utf8')).trim().split('\n'), ['chatgpt.com', 'api.anthropic.com']);
  assert.equal(await readFile(codexFile, 'utf8'), codexAuth);
  assert.equal(await readFile(claudeFile, 'utf8'), claudeAuth);
});
