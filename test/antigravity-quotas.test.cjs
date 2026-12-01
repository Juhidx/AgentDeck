const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { AntigravityQuotaCollector, normalizeAntigravityQuota } = require('../dist/runtime/quotas/antigravity');
const { AntigravityHubSource } = require('../dist/runtime/sources/antigravity-source');
const { agyUsageInvocation } = require('../dist/runtime/sources/antigravity-cli');
const { SessionTitleReader } = require('../dist/runtime/session-titles');
const { readQuotaResets } = require('../dist/runtime/quota-resets');
const { processDueQuotaResets } = require('../dist/runtime/quota-reset-watcher');
const { readAlerts } = require('../dist/runtime/alerts/store');

const now = Date.parse('2026-12-01T08:00:00Z');
const unavailable = { provider: 'antigravity', status: 'unavailable' };
const cli = join(__dirname, '../dist/runtime/cli.js');
const run = promisify(execFile);
const fiveHourReset = '2026-12-01T11:00:00Z';
const fixtureSummary = {
  response: {
    email: 'private@example.test',
    groups: [
      { displayName: 'Claude / GPT Models', buckets: [
        { window: 'weekly', remainingFraction: 0.1, resetTime: '2026-12-05T13:00:00+02:00' },
        { window: '5h', remainingFraction: 0.6 },
      ] },
      { displayName: 'Gemini Models', buckets: [
        { window: '18000s', remainingFraction: 0.75, resetTime: fiveHourReset },
        { window: '604800s', remainingFraction: 0.89, resetTime: '2026-12-06T09:00:00Z' },
      ] },
    ],
  },
};

async function temporaryFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'agentdeck-antigravity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function publishHub(root, port, { pid = process.pid, token = 'fixture-token' } = {}) {
  const directory = join(root, 'daemon');
  await mkdir(directory, { recursive: true });
  const path = join(directory, `hub_${port}.json`);
  await writeFile(path, JSON.stringify({ pid, httpPort: port, csrfToken: token }));
  return path;
}

test('Antigravity keeps both pool limits and normalizes only reported reset times', () => {
  const snapshot = normalizeAntigravityQuota(fixtureSummary, now);
  assert.deepEqual(snapshot, {
    provider: 'antigravity', status: 'available', observedAt: '2026-12-01T08:00:00.000Z',
    windows: [
      { pool: 'gemini', kind: 'primary', durationMinutes: 300, usedPercent: 25, resetsAt: '2026-12-01T11:00:00.000Z' },
      { pool: 'gemini', kind: 'secondary', durationMinutes: 10_080, usedPercent: 11, resetsAt: '2026-12-06T09:00:00.000Z' },
      { pool: 'claude-gpt', kind: 'primary', durationMinutes: 300, usedPercent: 40, resetsAt: null },
      { pool: 'claude-gpt', kind: 'secondary', durationMinutes: 10_080, usedPercent: 90, resetsAt: '2026-12-05T11:00:00.000Z' },
    ],
  });
  assert.doesNotMatch(JSON.stringify(snapshot), /private@example/);
});

test('Antigravity skips ambiguous windows, unknown pools and incomplete quota buckets', () => {
  const summary = normalizeAntigravityQuota({ response: { groups: [
    { displayName: 'Other Models', buckets: [{ window: '5h', remainingFraction: 0.5 }] },
    { displayName: 'Gemini', buckets: [
      { displayName: 'Five Hour Limit Remaining', remainingFraction: 0 },
      { window: '5h', remainingFraction: 0.5 },
      { window: 'Weekly', remainingFraction: 0, disabled: true },
      { window: 'Weekly' },
      { window: 'Weekly', remainingFraction: -1 },
    ] },
    { displayName: 'Claude and GPT models', buckets: [{ window: 'weekly', remainingFraction: 0, resetTime: '2026-12-06' }] },
  ] } }, now);
  assert.deepEqual(summary.windows, [
    { pool: 'claude-gpt', kind: 'secondary', durationMinutes: 10_080, usedPercent: 100, resetsAt: null },
  ]);
  assert.deepEqual(normalizeAntigravityQuota({ response: {} }, now), unavailable);
});

test('hub discovery ignores dead and mismatched records and chooses the newest live hub', async t => {
  const root = await temporaryFixture(t);
  const cliRoot = join(root, 'cli');
  const first = await publishHub(root, 27101, { token: 'first-token' });
  await utimes(first, new Date(now - 1000), new Date(now - 1000));
  const second = await publishHub(cliRoot, 27102, { token: 'second-token' });
  await utimes(second, new Date(now), new Date(now));
  await publishHub(cliRoot, 27103, { pid: 0 });
  await writeFile(join(cliRoot, 'daemon', 'hub_27104.json'), JSON.stringify({ pid: process.pid, httpPort: 27105, csrfToken: 'wrong-token' }));
  await writeFile(join(cliRoot, 'daemon', 'hub_27105.json'), '{');
  const source = new AntigravityHubSource();
  assert.deepEqual(await source.discover([root, cliRoot]), { pid: process.pid, port: 27102, token: 'second-token', modifiedAt: now });
});

test('collector shares refreshes, rechecks at reset, and scopes snapshots to a changed hub credential', async t => {
  const home = await temporaryFixture(t);
  let time = now;
  let hits = 0;
  let token = 'fixture-first';
  let enabled = false;
  const options = {
    home, enabled: () => enabled, roots: () => [home], clock: () => time,
    source: {
      async discover() { return { pid: process.pid, port: 27102, token, modifiedAt: now }; },
      async readQuotaSummary() { hits++; return fixtureSummary; },
    },
  };
  const collector = new AntigravityQuotaCollector(options);
  assert.deepEqual(await collector.collect(), { ...unavailable, disabled: true });
  assert.deepEqual(await readdir(home), []);
  enabled = true;
  time = Date.parse(fiveHourReset) - 1000;
  const first = await collector.collect(true);
  assert.deepEqual(await new AntigravityQuotaCollector(options).collect(true), first);
  assert.equal(hits, 1);
  time += 1000;
  const afterReset = await collector.collect();
  assert.notEqual(afterReset.observedAt, first.observedAt);
  token = 'fixture-second';
  await collector.collect();
  assert.equal(hits, 3);
});

test('both Antigravity pools deduplicate reset and low-quota alerts independently', async t => {
  const home = await temporaryFixture(t);
  const options = {
    home, roots: () => [home], clock: () => now,
    source: {
      async discover() { return { pid: process.pid, port: 27102, token: 'fixture-token', modifiedAt: now }; },
      async readQuotaSummary() {
        return { response: { groups: ['Gemini', 'Claude and GPT'].map(displayName => ({
          displayName, buckets: [{ window: '5h', remainingFraction: 0.1, resetTime: fiveHourReset }],
        })) } };
      },
    },
  };
  await new AntigravityQuotaCollector(options).collect();
  await new AntigravityQuotaCollector(options).collect(true);
  const schedules = await readQuotaResets(home);
  assert.deepEqual(schedules.map(entry => entry.pool).sort(), ['claude-gpt', 'gemini']);
  await processDueQuotaResets(home, Date.parse(fiveHourReset));
  await processDueQuotaResets(home, Date.parse(fiveHourReset));
  const { history } = await readAlerts(home);
  for (const category of ['quotaReset', 'lowQuota']) {
    assert.deepEqual(history.filter(record => record.category === category).map(record => record.event.pool).sort(), ['claude-gpt', 'gemini']);
  }
});

test('Antigravity context caps recent transcripts and publishes only normalized counters', async t => {
  const home = await temporaryFixture(t);
  const provider = join(home, 'provider');
  for (let index = 0; index < 12; index++) {
    const directory = join(provider, 'brain', `session-${index}`, '.system_generated', 'logs');
    await mkdir(directory, { recursive: true });
    const transcript = join(directory, 'transcript.jsonl');
    await writeFile(transcript, [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>Review mail for reader@example.test</USER_REQUEST><ADDITIONAL_METADATA>private' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 3000, cache_read_tokens: 2000, output_tokens: 500,
        ...(index === 11 && { model_context_window: 10000 }) }),
      '{"type":"PLANNER_RESPONSE"', '',
    ].join('\n'));
    await utimes(transcript, new Date(now + index * 1000), new Date(now + index * 1000));
  }
  const escaped = join(provider, 'brain', 'escaped');
  const outside = join(home, 'outside');
  await mkdir(join(outside, 'logs'), { recursive: true });
  await writeFile(join(outside, 'logs', 'transcript.jsonl'), '{"type":"PLANNER_RESPONSE","input_tokens":12345}');
  await mkdir(escaped);
  await symlink(outside, join(escaped, '.system_generated'), process.platform === 'win32' ? 'junction' : 'dir');
  const collector = new AntigravityQuotaCollector({ home, roots: () => [provider], cliFallback: () => false });
  const snapshot = await collector.collect();
  assert.equal(snapshot.status, 'available');
  assert.deepEqual(snapshot.windows, []);
  assert.equal(snapshot.context.conversations.length, 10);
  assert.deepEqual(snapshot.context.active, {
    sessionId: 'session-11', observedAt: new Date(now + 11000).toISOString(),
    usedTokens: 5000, capacityTokens: 10000, usedPercent: 50,
  });
  assert.equal(snapshot.context.conversations[1].usedPercent, null);
  assert.ok(snapshot.context.conversations.every(row => row.sessionId !== 'escaped'));
  assert.doesNotMatch(JSON.stringify(snapshot), /reader@example|private|transcript/);
  const titles = await new SessionTitleReader(true, () => [provider]).read([{ provider: 'antigravity', sessionId: 'session-11' }]);
  assert.equal(titles.get('antigravity:session-11'), 'Review mail for [email]');
});

test('Windows usage shims quote absolute paths and reject shell metacharacters', () => {
  assert.deepEqual(agyUsageInvocation('C:\\Program Files\\Antigravity\\agy.cmd', 'win32', 'C:\\Windows'), {
    file: 'C:\\Windows\\System32\\cmd.exe',
    args: ['/d', '/s', '/c', '""C:\\Program Files\\Antigravity\\agy.cmd" -p /usage --output-format json"'],
    windowsVerbatimArguments: true,
  });
  for (const unsafe of ['agy.cmd', 'C:\\Bad&More\\agy.cmd', 'C:\\Bad%PATH%\\agy.bat', 'C:\\Bad!\\agy.cmd']) {
    assert.equal(agyUsageInvocation(unsafe, 'win32'), undefined);
  }
});

test('the opted-in CLI fallback reads structured usage from a temporary executable', async t => {
  const root = await temporaryFixture(t);
  const bin = join(root, 'fixture bin');
  await mkdir(bin);
  const payload = JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{
    name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.6 }],
  }] } } });
  await writeFile(join(bin, 'usage.json'), payload);
  const windows = process.platform === 'win32';
  const executable = join(bin, windows ? 'agy.cmd' : 'agy');
  await writeFile(executable, windows ? '@type "%~dp0usage.json"\r\n' : '#!/bin/sh\n/bin/cat "${0%/*}/usage.json"\n');
  if (!windows) await chmod(executable, 0o700);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
  Object.assign(env, { PATH: bin, AGENTDECK_HOME: join(root, 'agentdeck'), ANTIGRAVITY_HOME: join(root, 'provider'), AGENTDECK_ANTIGRAVITY_CLI: '0' });
  const collect = () => run(process.execPath, [cli, 'quotas', 'antigravity'], { env, timeout: 10_000 });
  assert.deepEqual(JSON.parse((await collect()).stdout), unavailable);
  env.AGENTDECK_ANTIGRAVITY_CLI = '1';
  const snapshot = JSON.parse((await collect()).stdout);
  assert.equal(snapshot.source, 'cli');
  assert.equal(snapshot.windows[0].usedPercent, 40);
});

test('CLI queries only the advertised loopback hub and caches normalized readings', async t => {
  const root = await temporaryFixture(t);
  const provider = join(root, 'provider home');
  let requests = 0;
  let observed;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests++;
    observed = [req.method, req.url, req.headers['x-codeium-csrf-token'], JSON.parse(Buffer.concat(chunks).toString())];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(fixtureSummary));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = { ...process.env, ANTIGRAVITY_HOME: provider, AGENTDECK_HOME: join(root, 'agentdeck') };
  const collect = (...args) => run(process.execPath, [cli, 'quotas', 'antigravity', ...args], { env, timeout: 10_000 });
  assert.deepEqual(JSON.parse((await collect()).stdout), unavailable);

  const hub = await publishHub(provider, server.address().port);
  const first = await collect('--refresh');
  assert.equal(first.stderr, '');
  assert.equal(JSON.parse(first.stdout).status, 'available');
  assert.equal(JSON.parse(first.stdout).windows.length, 4);
  assert.deepEqual(observed, ['POST', '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
    'fixture-token', { forceRefresh: true }]);
  assert.equal((await collect()).stdout, first.stdout);
  assert.equal(requests, 1);

  const cacheDir = join(env.AGENTDECK_HOME, 'quotas');
  const [cache] = await readdir(cacheDir);
  assert.doesNotMatch(await readFile(join(cacheDir, cache), 'utf8'), /fixture-token|private@example/);
  await rm(hub);
  assert.deepEqual(JSON.parse((await collect()).stdout), unavailable);
});
