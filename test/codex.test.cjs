const assert = require('node:assert/strict');
const { fixtureEnvironment, tempDirectory } = require('./helpers/fixture.cjs');
const { execFileSync } = require('node:child_process');
const { mkdir, readFile, readdir, rm, utimes, writeFile } = require('node:fs/promises');

const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { setTimeout } = require('node:timers/promises');
const { readCodexQuotas } = require('../dist/runtime/codex');
const { summarizeQuotaWindows } = require('../dist/shared/quotas');
const { CodexSubagentReader, readCodexThreadNames } = require('../dist/runtime/sources/codex-source');

async function temporaryHome(t) {
  const home = await tempDirectory(t, 'AgentDeck test ');
  return home;
}

test('Codex live rollouts and thread indexes reuse unchanged reads and detect appended data', async t => {
  const home = await temporaryHome(t);
  const now = new Date();
  const timestamp = now.toISOString();
  const day = timestamp.slice(0, 10);
  const sessions = join(home, 'sessions');
  const leaf = join(sessions, ...day.split('-'));
  await mkdir(leaf, { recursive: true });
  const rollout = join(leaf, `rollout-${day}T08-00-00-child.jsonl`);
  const index = join(home, 'session_index.jsonl');
  const lines = record => JSON.stringify(record) + '\n';
  const meta = { type: 'session_meta', timestamp,
    payload: { id: 'child', source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } } } };
  await writeFile(rollout, lines(meta));
  await writeFile(index, lines({ id: 'child', thread_name: 'Initial title' }));
  await Promise.all([rollout, index].map(path => utimes(path, now, now)));
  const files = require('node:fs/promises');
  const open = files.open;
  const opens = [];
  t.mock.method(files, 'open', (path, ...args) => {
    opens.push(path);
    return open(path, ...args);
  });
  const reader = new CodexSubagentReader(sessions);
  const ids = new Set(['child']);
  assert.equal((await reader.read())[0].status, 'active');
  assert.equal((await readCodexThreadNames(ids, home)).get('child'), 'Initial title');
  assert.equal((await reader.read())[0].status, 'active');
  assert.equal((await readCodexThreadNames(ids, home)).get('child'), 'Initial title');
  assert.deepEqual(opens, [rollout, index]);

  await files.appendFile(rollout, lines({ type: 'event_msg', timestamp, payload: { type: 'task_complete' } }));
  await files.appendFile(index, lines({ id: 'child', thread_name: 'New title' }));
  await Promise.all([rollout, index].map(path => utimes(path, now, now)));
  assert.equal((await reader.read())[0].status, 'finished');
  assert.equal((await readCodexThreadNames(ids, home)).get('child'), 'New title');
  assert.deepEqual(opens, [rollout, index, rollout, index]);
});

function overrideQuotaHomes(t, home) {
  const agentDeck = join(home, 'agentdeck');
  for (const [key, value] of Object.entries({ CODEX_HOME: home, AGENTDECK_HOME: agentDeck })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  return agentDeck;
}

test('concurrent forced Codex refreshes share a slow collector result', async t => {
  const home = await temporaryHome(t);
  const { sharedCodexQuotas } = require('../dist/runtime/quota-cache');
  const codex = require('../dist/runtime/codex');
  overrideQuotaHomes(t, home);
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  const snapshot = { provider: 'codex', status: 'no-data' };
  const collect = t.mock.method(codex, 'readCodexQuotas', async () => {
    started();
    await setTimeout(400);
    return snapshot;
  });
  const first = sharedCodexQuotas(true);
  await entered;
  assert.deepEqual(await Promise.all([first, sharedCodexQuotas(true)]), [snapshot, snapshot]);
  assert.equal(collect.mock.callCount(), 1);
});

async function writeRollout(home, name, lines, day = '30') {
  const directory = join(home, 'sessions', '2026', '11', day);
  await mkdir(directory, { recursive: true });
  const path = join(directory, `rollout-${name}.jsonl`);
  await writeFile(path, lines.join('\r\n'));
  return path;
}

function quotaEvent(timestamp, limits) {
  return JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'token_count', rate_limits: limits } });
}

test('a reset deadline invalidates a freshly cached pre-reset reading', async t => {
  const home = await temporaryHome(t);
  const { CodexQuotaCollector } = require('../dist/runtime/quotas/codex-grants');
  const { readQuotaResets } = require('../dist/runtime/quota-resets');
  const ambient = overrideQuotaHomes(t, join(home, 'ambient'));
  const profile = join(home, 'injected Codex profile');
  const state = join(home, 'injected AgentDeck state');
  let now = Date.UTC(2026, 11, 1, 8);
  const collector = new CodexQuotaCollector({ home: state, profile, clock: () => now, enabled: () => false });
  const rollout = await writeRollout(profile, 'reset-fixture', [quotaEvent(new Date(now).toISOString(), {
    primary: { used_percent: 60, window_minutes: 300, resets_at: now + 50 },
  })]);
  const before = await collector.collectWithHistory(true);
  assert.equal(before.snapshot.windows[0].usedPercent, 60);
  assert.deepEqual(before.history.map(sample => sample.usedPercent), [60]);
  assert.deepEqual((await readQuotaResets(state)).map(reset => reset.resetsAt), [now + 50]);
  now += 100;
  await writeFile(rollout, quotaEvent(new Date(now).toISOString(), {
    primary: { used_percent: 5, window_minutes: 300, resets_at: now + 300 * 60_000 },
  }));
  assert.equal((await collector.collect(true)).windows[0].usedPercent, 5);
  await assert.rejects(readdir(ambient), { code: 'ENOENT' });
});

function contextEvent(timestamp, used, capacity = 200_000, turnId) {
  return JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'token_count', turn_id: turnId, info: {
    last_token_usage: { total_tokens: used }, total_token_usage: { total_tokens: 9_000_000 }, model_context_window: capacity,
  } } });
}

function turnContext(timestamp, turnId, model, effort) {
  return JSON.stringify({ timestamp, type: 'turn_context', payload: { turn_id: turnId, model, effort } });
}

test('reads Codex context separately from quotas and caps recent conversations at ten', async t => {
  const home = await temporaryHome(t);
  const start = Date.UTC(2026, 10, 30, 8);
  for (let index = 0; index < 12; index++) {
    await writeRollout(home, `2026-11-30T08-00-00-conversation-${index}`, [
      contextEvent(new Date(start + index * 1000).toISOString(), 40_000 + index),
      ...(index === 5 ? [quotaEvent(new Date(start + 500).toISOString(), { primary: { used_percent: 42 } })] : []),
      ...(index === 11 ? [contextEvent(new Date(start + 12_000).toISOString(), 0, 0), '{"type":'] : []),
    ]);
  }
  const snapshot = await readCodexQuotas(home);
  assert.equal(snapshot.windows[0].usedPercent, 42);
  assert.equal(snapshot.observedAt, new Date(start + 500).toISOString());
  assert.deepEqual(snapshot.context.active, {
    sessionId: 'conversation-11', observedAt: new Date(start + 11_000).toISOString(),
    usedTokens: 40_011, capacityTokens: 200_000, usedPercent: 40_011 / 200_000 * 100,
  });
  assert.equal(snapshot.context.conversations.length, 10);
  assert.equal(snapshot.context.conversations.at(-1).sessionId, 'conversation-2');
});

test('standalone quota refresh preserves context-only readings in the shared cache', async t => {
  const home = await temporaryHome(t);
  const time = '2026-11-30T09:00:00Z';
  const rollout = await writeRollout(home, '2026-11-30T09-00-00-session-context', [
    '{"type":"response_item","payload":{"role":"user","content":"private fixture text"}}',
    turnContext('2026-11-30T08:59:59Z', 'reading-turn', 'gpt-fixture', 'xhigh'),
    contextEvent(time, 50_000, 200_000, 'reading-turn'),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(300 * 1024) } }),
    turnContext('2026-11-30T09:00:02Z', 'later-turn', 'later-model', 'low'),
  ]);
  const env = fixtureEnvironment(home, { AGENTDECK_HOME: join(home, 'agentdeck'), CODEX_HOME: home });
  const cli = resolve(__dirname, '../dist/runtime/cli.js');
  const first = execFileSync(process.execPath, [cli, 'quotas'], { env, encoding: 'utf8' });
  const snapshot = JSON.parse(first);
  assert.equal(snapshot.status, 'available');
  assert.deepEqual(snapshot.windows, []);
  assert.equal(snapshot.context.active.usedPercent, 25);
  assert.equal(snapshot.context.active.model, 'gpt-fixture');
  assert.equal(snapshot.context.active.reasoningEffort, 'xhigh');
  assert.doesNotMatch(first, /private fixture|rollout-2026|later-model/);
  await rm(rollout);
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, [cli, 'quotas'], { env, encoding: 'utf8' })), snapshot);
});

test('Codex context metadata stays within its turn and omits unsafe model values', async t => {
  const home = await temporaryHome(t);
  const time = '2026-11-30T09:00:00Z';
  const count = contextEvent(time, 50_000);
  const previous = turnContext('2026-11-30T08:59:58Z', 'previous', 'previous-model', 'low');
  const start = JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'current' } });
  const rollout = await writeRollout(home, '2026-11-30T09-00-00-turn-fixture', [previous, start, count]);
  const active = async () => (await readCodexQuotas(home)).context.active;
  assert.equal((await active()).model, undefined);
  await writeFile(rollout, [previous, contextEvent(time, 50_000, 200_000, 'current')].join('\n'));
  assert.equal((await active()).model, undefined);
  await writeFile(rollout, [
    previous, start, turnContext('2026-11-30T08:59:59Z', 'current', 'gpt-oss:20b', 'minimal'), count,
  ].join('\n'));
  assert.equal((await active()).model, 'gpt-oss:20b');
  assert.equal((await active()).reasoningEffort, 'minimal');
  await writeFile(rollout, [turnContext('2026-11-30T08:59:59Z', 'current', 'owner@example.test', 'invalid'), count].join('\n'));
  const reading = await active();
  assert.equal(reading.model, undefined);
  assert.equal(reading.reasoningEffort, undefined);
});

test('selects the latest valid quota event and normalizes both reset formats', async t => {
  const home = await temporaryHome(t);
  await writeRollout(home, 'older-session', [
    'x'.repeat(300 * 1024),
    quotaEvent('2026-11-30T08:00:00-02:00', {
      primary: { used_percent: 34, window_minutes: 300, resets_in_seconds: 1800 },
      secondary: { used_percent: 91.5, window_minutes: 10080, resets_at: 1796032800 },
    }),
    '{"type":"event_msg","payload":{"type":"token_count","rate_limits":',
  ]);
  await writeRollout(home, 'newer-session', [
    quotaEvent('2026-11-30T09:30:00Z', { primary: { used_percent: 10 } }),
    quotaEvent('2026-11-30T10:30:00Z', null),
  ]);

  assert.deepEqual(await readCodexQuotas(home), {
    provider: 'codex', status: 'available', observedAt: '2026-11-30T10:00:00.000Z',
    windows: [
      { kind: 'primary', usedPercent: 34, durationMinutes: 300, resetsAt: '2026-11-30T10:30:00.000Z' },
      { kind: 'secondary', usedPercent: 91.5, durationMinutes: 10080, resetsAt: new Date(1796032800 * 1000).toISOString() },
    ],
  });
});

test('distinguishes missing session data from a directory read error', async t => {
  const home = await temporaryHome(t);
  const { parseCodexSnapshot } = require('../dist/runtime/quota-cache');
  assert.deepEqual(await readCodexQuotas(home), { provider: 'codex', status: 'no-data' });

  await writeFile(join(home, 'sessions'), 'this should be a directory');
  const unreadable = { provider: 'codex', status: 'unreadable', code: 'ENOTDIR' };
  assert.deepEqual(await readCodexQuotas(home), unreadable);
  assert.deepEqual(parseCodexSnapshot(unreadable), unreadable);
  assert.deepEqual(parseCodexSnapshot({ ...unreadable, code: 'PRIVATE_TOKEN' }), { provider: 'codex', status: 'unreadable' });
});

test('empty day directories do not displace a Codex quota reading', async t => {
  const home = await temporaryHome(t);
  await writeRollout(home, 'older', [quotaEvent('2026-11-30T08:00:00Z', { primary: { used_percent: 8 } })], '01');
  await Promise.all(['02', '03', '04', '05', '06', '07', '08'].map(day => mkdir(join(home, 'sessions', '2026', '11', day))));
  assert.equal((await readCodexQuotas(home)).windows[0].usedPercent, 8);
});

test('named Codex accounts use independent caches within one provider home', async t => {
  const home = await temporaryHome(t);
  const { sharedCodexQuotas } = require('../dist/runtime/quota-cache');
  const agentDeck = overrideQuotaHomes(t, home);
  const first = await writeRollout(home, 'account-fixture', [quotaEvent('2026-11-30T08:00:00Z', { primary: { used_percent: 8 } })]);
  assert.equal((await sharedCodexQuotas(false, 'acct_one')).windows[0].usedPercent, 8);
  await writeFile(first, quotaEvent('2026-11-30T09:00:00Z', { primary: { used_percent: 16 } }));
  assert.equal((await sharedCodexQuotas(false, 'acct_two')).windows[0].usedPercent, 16);
  assert.equal((await sharedCodexQuotas(false, 'acct_one')).windows[0].usedPercent, 8);
  assert.equal((await readdir(join(agentDeck, 'quotas'))).filter(name => name.endsWith('.json')).length, 2);
});

test('finds a recently modified parent rollout behind newer subagents and large tool output', async t => {
  const home = await temporaryHome(t);
  const parent = await writeRollout(home, 'old-parent', [
    quotaEvent('2026-11-30T12:00:00Z', { primary: { used_percent: 83 } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(2 * 1024 * 1024) } }),
  ], '29');
  const now = Date.now();
  await utimes(parent, new Date(now), new Date(now));
  for (let index = 0; index < 18; index++) {
    const child = await writeRollout(home, `subagent-${index}`, [
      quotaEvent('2026-11-30T11:00:00Z', { primary: { used_percent: 12 } }),
    ]);
    const earlier = new Date(now - 1000 - index * 1000);
    await utimes(child, earlier, earlier);
  }
  const snapshot = await readCodexQuotas(home);
  assert.equal(snapshot.status, 'available');
  assert.equal(snapshot.windows[0].usedPercent, 83);
});

test('finds an active long-running rollout in a creation-date folder months behind newer day folders', async t => {
  const home = await temporaryHome(t);
  const now = Date.now();
  for (let day = 1; day <= 20; day++) {
    const empty = await writeRollout(home, `newer-${day}`, [JSON.stringify({ type: 'session_meta' })], String(day).padStart(2, '0'));
    const older = new Date(now - 60_000 - day * 1000);
    await utimes(empty, older, older);
  }
  const oldDirectory = join(home, 'sessions', '2026', '08', '01');
  await mkdir(oldDirectory, { recursive: true });
  const active = join(oldDirectory, 'rollout-long-running.jsonl');
  await writeFile(active, quotaEvent('2026-12-20T11:00:00Z', { primary: { used_percent: 31 } }));
  await utimes(active, new Date(now), new Date(now));
  const snapshot = await readCodexQuotas(home);
  assert.equal(snapshot.status, 'available');
  assert.equal(snapshot.windows[0].usedPercent, 31);
});

test('quota summary excludes expired windows and marks all-expired readings as reset due', () => {
  const expireAt = '2026-11-30T11:00:00.000Z';
  const resetLater = '2026-11-30T12:00:00.000Z';
  const windows = [
    { kind: 'primary', usedPercent: 99, resetsAt: expireAt },
    { kind: 'secondary', usedPercent: 20, resetsAt: resetLater },
  ];
  assert.deepEqual(summarizeQuotaWindows(windows, Date.parse(expireAt)), { usedPercent: 20, nextResetAt: Date.parse(resetLater) });
  assert.deepEqual(summarizeQuotaWindows(windows, Date.parse(resetLater)), { usedPercent: null, nextResetAt: null });
});

test('the CLI returns normalized Codex quotas and shares its cache only within the same provider home', async t => {
  const home = await temporaryHome(t);
  const firstProfile = join(home, 'first');
  const secondProfile = join(home, 'second');
  await writeRollout(firstProfile, 'test', [
    JSON.stringify({ type: 'session_meta', payload: { title: 'private conversation' } }),
    quotaEvent('2026-11-30T11:00:00Z', { primary: { used_percent: 4, token: 'private token' } }),
  ]);
  const shared = join(home, 'agentdeck');
  const cli = resolve(__dirname, '../dist/runtime/cli.js');
  function quota(profile, ...args) {
    return JSON.parse(execFileSync(process.execPath, [cli, 'quotas', ...args], {
      env: fixtureEnvironment(home, { CODEX_HOME: profile, AGENTDECK_HOME: shared }), encoding: 'utf8',
    }));
  }

  assert.deepEqual(quota(firstProfile), {
    provider: 'codex', status: 'available', observedAt: '2026-11-30T11:00:00.000Z',
    windows: [{ kind: 'primary', usedPercent: 4, durationMinutes: null, resetsAt: null }],
  });
  const directory = join(shared, 'quotas');
  const [name] = await readdir(directory);
  const cacheFile = join(directory, name);
  const cache = JSON.parse(await readFile(cacheFile, 'utf8'));
  await writeFile(cacheFile, JSON.stringify({ ...cache, checkedAt: Date.now() - 1000 }));
  await writeRollout(firstProfile, 'test', [quotaEvent('2026-11-30T11:05:00Z', { primary: { used_percent: 5 } })]);
  assert.equal(quota(firstProfile).windows[0].usedPercent, 4);
  assert.equal(quota(secondProfile).status, 'no-data');
  assert.equal(quota(firstProfile, '--refresh').windows[0].usedPercent, 5);
});

test('readCodexQuotas honors model_auto_compact_token_limit and profile overrides in config.toml', async t => {
  const home = await temporaryHome(t);
  await writeRollout(home, '2026-12-20T10-00-00-astra-ctx', [
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-20T10:00:00Z', payload: { turn_id: 't1', model: 'gpt-6.3-astra', effort: 'high' } }),
    JSON.stringify({
      type: 'event_msg', timestamp: '2026-12-20T10:01:00Z',
      payload: {
        type: 'token_count', turn_id: 't1',
        info: { last_token_usage: { total_tokens: 140_000 }, model_context_window: 258_400 },
      },
    }),
  ]);

  const withoutConfig = await readCodexQuotas(home);
  assert.equal(withoutConfig.context.active.capacityTokens, 258_400);

  await writeFile(join(home, 'config.toml'), [
    'model = "gpt-6.3-astra"',
    'model_context_window = 872_000',
    'model_auto_compact_token_limit = 700_000 # autocompact threshold',
  ].join('\n'));
  const withTopLevel = await readCodexQuotas(home);
  assert.equal(withTopLevel.context.active.capacityTokens, 700_000);
  assert.equal(withTopLevel.context.active.usedPercent, 20);

  await writeFile(join(home, 'config.toml'), [
    'profile = "wide"',
    'model_auto_compact_token_limit = 500_000',
    '[profiles.wide]',
    'model_auto_compact_token_limit = 700000',
  ].join('\n'));
  const withProfile = await readCodexQuotas(home);
  assert.equal(withProfile.context.active.capacityTokens, 700_000);
  assert.equal(withProfile.context.active.usedPercent, 20);
});
