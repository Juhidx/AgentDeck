const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { readCodexQuotas } = require('../dist/runtime/codex');
const { summarizeQuotaWindows } = require('../dist/shared/quotas');

async function temporaryHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'AgentDeck test '));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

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
  assert.deepEqual(await readCodexQuotas(home), { provider: 'codex', status: 'no-data' });

  await writeFile(join(home, 'sessions'), 'this should be a directory');
  assert.deepEqual(await readCodexQuotas(home), { provider: 'codex', status: 'unreadable' });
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
  const variables = { CODEX_HOME: home, AGENTDECK_HOME: join(home, 'agentdeck') };
  for (const [key, value] of Object.entries(variables)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const first = await writeRollout(home, 'account-fixture', [quotaEvent('2026-11-30T08:00:00Z', { primary: { used_percent: 8 } })]);
  assert.equal((await sharedCodexQuotas(false, 'acct_one')).windows[0].usedPercent, 8);
  await writeFile(first, quotaEvent('2026-11-30T09:00:00Z', { primary: { used_percent: 16 } }));
  assert.equal((await sharedCodexQuotas(false, 'acct_two')).windows[0].usedPercent, 16);
  assert.equal((await sharedCodexQuotas(false, 'acct_one')).windows[0].usedPercent, 8);
  assert.equal((await readdir(join(variables.AGENTDECK_HOME, 'quotas'))).filter(name => name.endsWith('.json')).length, 2);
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

test('standalone CLI honors CODEX_HOME and outputs only normalized quota data', async t => {
  const home = await temporaryHome(t);
  await writeRollout(home, 'cli', [
    JSON.stringify({ type: 'session_meta', payload: { title: 'private conversation' } }),
    quotaEvent('2026-11-30T11:00:00Z', { primary: { used_percent: 4, token: 'private token' } }),
  ]);

  const cli = resolve(__dirname, '../dist/runtime/cli.js');
  const json = execFileSync(process.execPath, [cli, 'quotas'], {
    env: { ...process.env, CODEX_HOME: home, AGENTDECK_HOME: join(home, 'agentdeck') }, encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(json), {
    provider: 'codex', status: 'available', observedAt: '2026-11-30T11:00:00.000Z',
    windows: [{ kind: 'primary', usedPercent: 4, durationMinutes: null, resetsAt: null }],
  });
});

test('shares cached quota reads across launches and isolates Codex homes', async t => {
  const home = await temporaryHome(t);
  const firstProfile = join(home, 'first');
  const secondProfile = join(home, 'second');
  await writeRollout(firstProfile, 'test', [quotaEvent('2026-11-30T11:00:00Z', { primary: { used_percent: 4 } })]);
  const shared = join(home, 'agentdeck');
  const cli = resolve(__dirname, '../dist/runtime/cli.js');
  function quota(profile, ...args) {
    return JSON.parse(execFileSync(process.execPath, [cli, 'quotas', ...args], {
      env: { ...process.env, CODEX_HOME: profile, AGENTDECK_HOME: shared }, encoding: 'utf8',
    }));
  }

  assert.equal(quota(firstProfile).windows[0].usedPercent, 4);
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
