const assert = require('node:assert/strict');
const { fixtureEnvironment, tempDirectory, withEnvOverrides } = require('./helpers/fixture.cjs');
const { execFile } = require('node:child_process');
const { chmod, mkdir, readdir, readFile, rm, symlink, utimes, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { once } = require('node:events');

const { join } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { AntigravityQuotaCollector, normalizeAntigravityQuota } = require('../dist/runtime/quotas/antigravity');
const { normalizeVerifiedAntigravityQuota } = require('../dist/runtime/quotas/antigravity-format');
const { pathDirectories } = require('../dist/runtime/executables');
const { AntigravityHubSource, readAntigravityStopIdentity } = require('../dist/runtime/sources/antigravity-source');
const { antigravityHomes, antigravityTranscriptHomes } = require('../dist/runtime/paths');
const { agyUsageInvocation, AntigravityCliQuotaSource } = require('../dist/runtime/sources/antigravity-cli');
const { SessionTitleReader } = require('../dist/runtime/session-titles');
const { readQuotaResets } = require('../dist/runtime/quota-resets');
const { processDueQuotaResets } = require('../dist/runtime/quota-reset-watcher');
const { readAlerts } = require('../dist/runtime/alerts/store');

const now = Date.parse('2026-12-01T08:00:00Z');
const unavailable = { provider: 'antigravity', status: 'unavailable' };
const cli = join(__dirname, '../dist/runtime/cli.js');
const run = promisify(execFile);

test('Windows discovers an Antigravity CLI in a quoted PATH directory', { skip: process.platform !== 'win32' }, async t => {
  const directory = await tempDirectory(t, 'AgentDeck quoted PATH ');
  const binary = join(directory, 'agy.exe');
  await writeFile(binary, 'fixture');
  const path = `\\current-drive;D:relative; " ${directory} " ;`;
  assert.deepEqual(pathDirectories(path), [directory]);
  withEnvOverrides(t, { PATH: path });
  assert.equal(await new AntigravityCliQuotaSource().findBinary(), binary);
});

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
  const root = await tempDirectory(t, 'agentdeck-antigravity-');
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

test('Antigravity ownerless verification accepts untouched 0% pools when another pool corroborates', () => {
  const ownerless = {
    response: {
      groups: [
        { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.73, resetTime: fiveHourReset }] },
        { displayName: 'Claude / GPT Models', buckets: [{ window: '5h', remainingFraction: 1 }] },
      ],
    },
  };
  const verified = normalizeVerifiedAntigravityQuota(ownerless, {
    identity: 'user@example.test',
    quotaEvidence: [{ model: 'Gemini Pro', remaining: 0.741, resetsAt: fiveHourReset }],
  }, now);
  assert.equal(verified.status, 'available');
  assert.equal(verified.windows.length, 2);

  const contradicted = normalizeVerifiedAntigravityQuota(ownerless, {
    identity: 'user@example.test',
    quotaEvidence: [
      { model: 'Gemini Pro', remaining: 0.741, resetsAt: fiveHourReset },
      { model: 'Claude Sonnet', remaining: 0.5, resetsAt: fiveHourReset },
    ],
  }, now);
  assert.deepEqual(contradicted, unavailable);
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

test('Antigravity saved quota refresh reserves room for the active account and preserves saved order', async t => {
  const home = await temporaryFixture(t);
  for (const { activeIndex, disable } of [
    { activeIndex: 0 }, { activeIndex: 4 }, { activeIndex: -1 }, { activeIndex: 4, disable: true },
  ]) {
    let enabled = true;
    const accounts = Array.from({ length: 5 }, (_, index) => ({
      accountId: `fixture-${index}`, isActive: index === activeIndex,
    }));
    const collector = new AntigravityQuotaCollector({
      home, roots: () => [home], enabled: () => enabled,
      source: { discoverAll: async () => [] },
      vault: { observe: async () => ({ state: { accounts }, ids: new Map() }) },
    });
    const reads = [];
    let finishActive;
    let finishInactive;
    const activeGate = new Promise(resolve => { finishActive = resolve; });
    const inactiveGate = new Promise(resolve => { finishInactive = resolve; });
    t.mock.method(collector.saved, 'read', async account => {
      reads.push(account.accountId);
      await (account.isActive ? activeGate : inactiveGate);
      return { ...account, status: 'unavailable' };
    });

    const refresh = await collector.saved.refreshSet(true);
    try {
      const activeId = accounts[activeIndex]?.accountId;
      const expectedFirst = activeId
        ? [activeId, ...accounts.filter(account => !account.isActive).slice(0, 3).map(account => account.accountId)]
        : accounts.slice(0, 4).map(account => account.accountId);
      assert.deepEqual(reads, expectedFirst);
      finishActive();
      assert.equal((await refresh.active)?.accountId, activeId);
      assert.deepEqual(reads, expectedFirst);
      if (disable) enabled = false;
      finishInactive();

      const cards = await refresh.accounts;
      const orderedIds = accounts.map(account => account.accountId);
      assert.deepEqual(cards.map(card => card.accountId), disable ? [] : orderedIds);
      assert.deepEqual(reads.toSorted(), (disable ? expectedFirst : orderedIds).toSorted());
    } finally {
      finishActive();
      finishInactive();
      await Promise.allSettled([refresh.active, refresh.accounts]);
    }
  }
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
  const collector = new AntigravityQuotaCollector({ home, roots: () => [join(home, 'quota-hub')], contextRoots: () => [provider], cliFallback: () => false });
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

test('Antigravity context resolves model, effort, and known context capacity percentage when window is omitted', async t => {
  const home = await temporaryFixture(t);
  const provider = join(home, 'provider');
  const writeSession = async (id, record, offsetMs) => {
    const dir = join(provider, 'brain', id, '.system_generated', 'logs');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'transcript.jsonl');
    await writeFile(file, `${JSON.stringify(record)}\n`);
    await utimes(file, new Date(now + offsetMs), new Date(now + offsetMs));
  };
  await writeSession('gemini-turn', {
    type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high',
    input_tokens: 10000, cache_read_tokens: 170000, output_tokens: 400,
  }, 3000);
  await writeSession('claude-turn', {
    type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-5',
    input_tokens: 20000, cache_read_tokens: 20000,
  }, 2000);
  await writeSession('unknown-turn', {
    type: 'PLANNER_RESPONSE', model: 'custom-experimental-model',
    input_tokens: 5000,
  }, 1000);

  const collector = new AntigravityQuotaCollector({ home, roots: () => [join(home, 'hub')], contextRoots: () => [provider], cliFallback: () => false });
  const snapshot = await collector.collect();
  assert.equal(snapshot.status, 'available');
  assert.equal(snapshot.context.conversations.length, 3);
  assert.deepEqual(snapshot.context.active, {
    sessionId: 'gemini-turn', observedAt: new Date(now + 3000).toISOString(),
    usedTokens: 180000, capacityTokens: 1000000, usedPercent: 18,
    model: 'gemini-4-neon', reasoningEffort: 'high',
  });
  assert.deepEqual(snapshot.context.conversations[1], {
    sessionId: 'claude-turn', observedAt: new Date(now + 2000).toISOString(),
    usedTokens: 40000, capacityTokens: 200000, usedPercent: 20,
    model: 'claude-sonnet-4-5',
  });
  assert.deepEqual(snapshot.context.conversations[2], {
    sessionId: 'unknown-turn', observedAt: new Date(now + 1000).toISOString(),
    usedTokens: 5000, capacityTokens: null, usedPercent: null,
    model: 'custom-experimental-model',
  });
});

test('Antigravity hub discovery finds the newest live hub past 64 stale hub files', async t => {
  const home = await temporaryFixture(t);
  const daemon = join(home, 'daemon');
  await mkdir(daemon, { recursive: true });
  for (let i = 0; i < 70; i++) {
    const port = 10000 + i;
    const file = join(daemon, `hub_${port}.json`);
    await writeFile(file, JSON.stringify({ pid: 999999999, httpPort: port, csrfToken: 'stale-token' }));
    const staleTime = new Date(now - (70 - i) * 60_000);
    await utimes(file, staleTime, staleTime);
  }
  const livePort = 62189;
  const liveFile = join(daemon, `hub_${livePort}.json`);
  await writeFile(liveFile, JSON.stringify({ pid: process.pid, httpPort: livePort, csrfToken: 'live-token' }));
  const liveTime = new Date(now + 60_000);
  await utimes(liveFile, liveTime, liveTime);

  const hubs = await new AntigravityHubSource().discoverAll([home]);
  assert.equal(hubs.length, 1);
  assert.equal(hubs[0].port, livePort);
  assert.equal(hubs[0].pid, process.pid);
});

test('Antigravity adds the IDE transcript root and binds Stop evidence to the callback path', async t => {
  const quotaRoots = antigravityHomes('');
  assert.equal(quotaRoots.length, 2);
  assert.deepEqual(antigravityTranscriptHomes(''), [...quotaRoots, join(quotaRoots[0], '..', 'antigravity-ide')]);
  const home = await temporaryFixture(t);
  const app = join(home, 'antigravity');
  const ide = join(home, 'antigravity-ide');
  assert.deepEqual(antigravityTranscriptHomes(ide), [ide]);
  const id = 'shared-session';
  const paths = [app, ide].map(root => join(root, 'brain', id, '.system_generated', 'logs'));
  await Promise.all(paths.map(dir => mkdir(dir, { recursive: true })));
  const [appTranscript, ideTranscript] = paths.map(dir => join(dir, 'transcript.jsonl'));
  const record = (content, at) => JSON.stringify({ type: 'USER_INPUT', created_at: new Date(at).toISOString(), content }) + '\n';
  await writeFile(appTranscript, record('App request', now + 1000));
  await writeFile(ideTranscript, record('IDE request', now));
  await utimes(appTranscript, new Date(now + 1000), new Date(now + 1000));
  await utimes(ideTranscript, new Date(now), new Date(now));
  const roots = [app, ide];
  assert.ok(await readAntigravityStopIdentity(id, 0, 'IDE request', ideTranscript, roots));
  assert.equal(await readAntigravityStopIdentity(id, 0, 'IDE request', appTranscript, roots), undefined);
  assert.equal(await readAntigravityStopIdentity(id, 0, 'App request', join(home, 'external.jsonl'), roots), undefined);
  const alias = join(home, 'linked-ide');
  await symlink(ide, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedTranscript = join(alias, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  assert.ok(await readAntigravityStopIdentity(id, 0, 'IDE request', linkedTranscript, [alias]));
  if (process.platform === 'win32') {
    assert.ok(await readAntigravityStopIdentity(id.toUpperCase(), 0, 'IDE request', linkedTranscript.toUpperCase(), [alias]));
  }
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
  await writeFile(executable, windows ?
    '@if defined NODE_OPTIONS exit /b 31\r\n@if defined ELECTRON_RUN_AS_NODE exit /b 32\r\n@type "%~dp0usage.json"\r\n' :
    '#!/bin/sh\n[ -z "${NODE_OPTIONS-}" ] && [ -z "${ELECTRON_RUN_AS_NODE-}" ] || exit 31\n/bin/cat "${0%/*}/usage.json"\n');
  if (!windows) await chmod(executable, 0o700);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
  Object.assign(env, { PATH: bin, AGENTDECK_HOME: join(root, 'agentdeck'), ANTIGRAVITY_HOME: join(root, 'provider'), AGENTDECK_ANTIGRAVITY_CLI: '0' });
  const collect = () => run(process.execPath, [cli, 'quotas', 'antigravity'], { env, timeout: 10_000 });
  assert.deepEqual(JSON.parse((await collect()).stdout), unavailable);
  env.AGENTDECK_ANTIGRAVITY_CLI = '1';
  env.NODE_OPTIONS = '--no-warnings';
  env.ELECTRON_RUN_AS_NODE = '1';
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
  const env = fixtureEnvironment(root, { ANTIGRAVITY_HOME: provider, AGENTDECK_HOME: join(root, 'agentdeck') });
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

test('Antigravity CLI tracks concurrent accounts, keeps their last verified quotas, and never saves hub credentials', async t => {
  const root = await temporaryFixture(t);
  const provider = join(root, 'provider home');
  const home = join(root, 'agentdeck');
  const reset = new Date(Date.now() + 60 * 60_000).toISOString();
  const env = fixtureEnvironment(root, { ANTIGRAVITY_HOME: provider, AGENTDECK_HOME: home, AGENTDECK_ANTIGRAVITY_CLI: '0' });
  const cliJson = async (...args) => JSON.parse((await run(process.execPath, [cli, ...args], { env, timeout: 10_000 })).stdout);

  const personal = await accountHub(t, provider, 'personal@example.test', 0.75, reset);
  const work = await accountHub(t, provider, 'work@example.test', 0.15, reset);
  const signedOut = await accountHub(t, provider, 'signed-out@example.test', 0.5, reset);
  signedOut.signIn(undefined, 0.5);
  const timestamp = Date.now();
  await Promise.all([utimes(personal.path, new Date(timestamp), new Date(timestamp)),
    utimes(work.path, new Date(timestamp - 2000), new Date(timestamp - 2000)),
    utimes(signedOut.path, new Date(timestamp + 2000), new Date(timestamp + 2000))]);
  const saved = await cliJson('accounts', 'import', 'antigravity', '--label', 'Personal');
  assert.equal(saved.storageMode, 'hub-managed');
  assert.equal(saved.isActive, true);
  const cards = await cliJson('quotas', 'antigravity', '--all-accounts', '--refresh');
  assert.deepEqual(cards.map(card => [card.accountLabel, card.isActive, card.source, card.windows[0]?.usedPercent]), [
    ['Personal', true, 'local-hub', 25], ['Antigravity account 2', false, 'local-hub', 85],
  ]);
  assert.equal(saved.accountId, cards[0].accountId);
  assert.equal(cards[0].planTier, 'Pro');
  assert.deepEqual(await cliJson('quotas', 'antigravity', '--account', cards[1].accountId), cards[1]);
  assert.equal(work.reads(), 1);
  assert.equal(personal.reads(), 1);

  await rm(personal.path);
  const after = await cliJson('quotas', 'antigravity', '--all-accounts');
  assert.equal(after[0].isActive, false);
  assert.equal(after[0].source, 'cached-inactive');
  assert.deepEqual(after[0].windows, cards[0].windows);
  assert.equal(after[0].observedAt, cards[0].observedAt);
  assert.equal(after[1].isActive, true);
  assert.equal((await cliJson('accounts', 'list', 'antigravity')).activeAccountId, cards[1].accountId);
  const confirmed = await cliJson('accounts', 'switch', 'antigravity', cards[1].accountId);
  assert.equal(confirmed.changed, false);
  await assert.rejects(run(process.execPath, [cli, 'accounts', 'switch', 'antigravity', cards[0].accountId], { env }),
    error => /Sign in to that account in Antigravity/.test(error.stderr));

  const vault = join(home, 'accounts', 'antigravity');
  assert.deepEqual((await readdir(vault)).sort(), ['identity.key', 'index.json']);
  const quotaCache = (await readdir(join(home, 'quotas'))).filter(name => name.endsWith('.json'));
  const values = await Promise.all(quotaCache.map(name => readFile(join(home, 'quotas', name), 'utf8')));
  const alerts = await readAlerts(home);
  const resets = await readQuotaResets(home);
  assert.equal(resets.some(row => row.accountId === cards[0].accountId), true);
  assert.equal(alerts.history.some(row => row.event.kind === 'quota.low' && row.event.accountId === cards[1].accountId), true);
  assert.doesNotMatch(JSON.stringify({ cards, after, alerts, resets, values }) + await readFile(join(vault, 'index.json'), 'utf8'),
    /personal@example|work@example|private-hub-token/);
});

test('named Antigravity quotas reject stale summaries and an identity change during the read', async t => {
  const root = await temporaryFixture(t);
  const provider = join(root, 'provider');
  const home = join(root, 'agentdeck');
  let time = Date.now();
  const reset = new Date(time + 60 * 60_000).toISOString();
  const hub = await accountHub(t, provider, 'first@example.test', 0.8, reset);
  const collector = new AntigravityQuotaCollector({ home, roots: () => [provider], clock: () => time });
  const [first] = await collector.saved.collectAll(true);
  assert.equal(first.windows[0].usedPercent, 20);
  assert.equal(first.source, 'local-hub');

  hub.signIn('second@example.test', 0.4);
  const stale = await collector.saved.collectAll(true);
  assert.equal(stale[0].source, 'cached-inactive');
  assert.equal(stale[1].isActive, true);
  assert.equal(stale[1].status, 'unavailable');
  assert.deepEqual(stale[1].windows, []);

  hub.setQuota(0.4, 'second@example.test');
  time += 16_000;
  hub.changeDuringQuota('third@example.test', 0.5);
  const duringSwitch = await collector.saved.collectAll(true);
  assert.equal(duringSwitch[1].status, 'unavailable');
  assert.deepEqual(await collector.saved.readHistory(stale[1].accountId), []);

  hub.setQuota(0.5, 'third@example.test');
  const recovered = await collector.saved.collectAll(true);
  assert.deepEqual(recovered.map(card => [card.accountId === first.accountId, card.isActive, card.windows[0]?.usedPercent]), [
    [true, false, 20], [false, false, undefined], [false, true, 50],
  ]);
  const { active, accounts } = await collector.saved.refreshSet(false);
  const profileReading = await collector.collectWithHistory(false, active);
  assert.equal(profileReading.snapshot.windows[0].usedPercent, 50);
  assert.deepEqual(profileReading.history.map(sample => sample.usedPercent), [50]);
  await accounts;
});

async function accountHub(t, provider, initialEmail, initialRemaining, reset) {
  let email = initialEmail;
  let remaining = initialRemaining;
  let summary = { remaining: initialRemaining };
  let change;
  let requests = 0;
  const token = 'private-hub-token-' + initialEmail.split('@')[0];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method !== 'POST' || req.headers['x-codeium-csrf-token'] !== token) {
      res.writeHead(401).end();
      return;
    }
    if (req.url.endsWith('/GetUserStatus')) {
      res.end(JSON.stringify({ userStatus: { email, userTier: { name: 'Pro' }, cascadeModelConfigData: {
        clientModelConfigs: [{ label: 'Gemini Pro', quotaInfo: { remainingFraction: remaining, resetTime: reset } }],
      } } }));
      return;
    }
    if (!req.url.endsWith('/RetrieveUserQuotaSummary') || JSON.parse(Buffer.concat(chunks).toString()).forceRefresh !== true) {
      res.writeHead(400).end();
      return;
    }
    requests++;
    res.end(JSON.stringify({ response: { ...(summary.email && { email: summary.email }), groups: [{
      displayName: 'Gemini', buckets: [{ window: '5h', remainingFraction: summary.remaining, resetTime: reset }],
    }] } }));
    change?.();
    change = undefined;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const path = await publishHub(provider, server.address().port, { token });
  function signIn(nextEmail, nextRemaining) {
    email = nextEmail;
    remaining = nextRemaining;
  }
  return {
    path, reads: () => requests, signIn,
    setQuota: (nextRemaining, owner) => { summary = { remaining: nextRemaining, email: owner }; },
    changeDuringQuota: (nextEmail, nextRemaining) => { change = () => signIn(nextEmail, nextRemaining); },
  };
}
