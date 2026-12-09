const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdir, readdir, readFile, writeFile } = require('node:fs/promises');
const { fixtureEnvironment, tempDirectory } = require('./helpers/fixture.cjs');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { QuotaHistory } = require('../dist/runtime/quota-history');
const { calculateQuotaPace, quotaSample } = require('../dist/shared/quotas');

const minute = 60_000;
const reset = Date.UTC(2026, 11, 1, 21);
const iso = value => new Date(value).toISOString();
const primary = (usedPercent, resetsAt = reset) => ({ kind: 'primary', usedPercent, durationMinutes: 300, resetsAt: iso(resetsAt) });

test('pace uses same-cycle samples, ignores short spans and outliers, and forecasts reset or exhaustion', () => {
  const now = reset - 60 * minute;
  const oneHourAgo = now - 60 * minute;
  const current = primary(80);
  assert.equal(calculateQuotaPace(current, iso(now), [], now).elapsedPercent, 80);
  const near = quotaSample(primary(79), iso(now - 4 * minute));
  const priorCycle = quotaSample(primary(1, reset - 300 * minute), iso(reset - 301 * minute));
  assert.deepEqual(calculateQuotaPace(current, iso(now), [near, priorCycle], now), { elapsedPercent: 80 });
  const first = quotaSample(primary(40, reset + 1000), iso(oneHourAgo));
  assert.deepEqual(calculateQuotaPace(current, iso(now), [near, first, priorCycle], now), {
    elapsedPercent: 80, burnRatePerHour: 40, forecast: { kind: 'runs-out', minutes: 30 },
  });
  assert.deepEqual(calculateQuotaPace(primary(50), iso(now), [first], now).forecast, { kind: 'lasts' });
  assert.deepEqual(calculateQuotaPace(primary(40), iso(now), [first], now).forecast, { kind: 'stable' });
  const noisy = quotaSample(primary(0), iso(now - 5 * minute));
  assert.deepEqual(calculateQuotaPace(current, iso(now), [noisy], now), { elapsedPercent: 80 });
  assert.equal(calculateQuotaPace(current, iso(now), [first], reset), undefined);
  assert.deepEqual(calculateQuotaPace(current, iso(now), [first], now + 16 * minute), { elapsedPercent: 85.33333333333334 });
  const beforeDrop = quotaSample(primary(81), iso(now - 10 * minute));
  assert.deepEqual(calculateQuotaPace(current, iso(now), [first, beforeDrop], now), { elapsedPercent: 80 });
  const afterDrop = quotaSample(primary(60), iso(now - 6 * minute));
  const recovered = calculateQuotaPace(primary(65), iso(now), [first, beforeDrop, afterDrop], now);
  assert.equal(recovered.burnRatePerHour, 50);
});

test('pace ages a fresh cached forecast from the observation time', () => {
  const observedAt = reset - 40 * minute;
  const now = observedAt + 14 * minute;
  const first = quotaSample(primary(40), iso(observedAt - 60 * minute));
  const forecast = usedPercent => calculateQuotaPace(primary(usedPercent), iso(observedAt), [first], now).forecast;

  assert.deepEqual(forecast(80), { kind: 'runs-out', minutes: 16 });
  assert.deepEqual(forecast(95), { kind: 'runs-out', minutes: 0 });
  assert.deepEqual(forecast(76), { kind: 'lasts' });
});

test('local history is bounded, deduplicated and isolated by provider home and account', async t => {
  const home = await tempDirectory(t, 'AgentDeck quota history ');
  const history = new QuotaHistory(home, () => reset - minute);
  const providerHome = join(home, 'provider');
  const snapshot = {
    provider: 'codex', status: 'available', observedAt: iso(reset - minute), windows: [primary(60)],
  };
  await Promise.all([history.record(snapshot, providerHome, 'acct_one'), history.record(snapshot, providerHome, 'acct_one')]);
  await history.record({ ...snapshot, windows: [primary(15)] }, providerHome, 'acct_two');
  assert.deepEqual((await history.read('codex', providerHome, 'acct_one')).map(sample => sample.usedPercent), [60]);
  assert.deepEqual((await history.read('codex', providerHome, 'acct_two')).map(sample => sample.usedPercent), [15]);
  assert.deepEqual(await history.read('codex', join(home, 'other'), 'acct_one'), []);
  assert.deepEqual(await history.read('claude', providerHome, 'acct_one'), []);
  const directory = join(home, 'quotas', 'history');
  const file = (await readdir(directory)).find(name => name.endsWith('-acct_one.jsonl'));
  const samples = Array.from({ length: 270 }, (_, index) => quotaSample(primary(10), iso(reset - (280 - index) * minute)));
  const expired = quotaSample(primary(2, reset - 181 * 24 * 60 * minute), iso(reset - (181 * 24 * 60 + 1) * minute));
  await writeFile(join(directory, file), ['invalid fixture row', ...samples.concat(expired).map(sample => JSON.stringify(sample))].join('\n'));
  await history.record(snapshot, providerHome, 'acct_one');
  const saved = (await readFile(join(directory, file), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(saved.length, 258);
  assert.deepEqual(saved[0], samples[0]);
  assert.equal(saved.at(-1).usedPercent, 60);
  assert.ok(saved.every(sample => sample.resetsAt === reset));
});

test('recent detail compaction preserves completed cycles before and after the eight-day cutoff', async t => {
  const home = await tempDirectory(t, 'AgentDeck quota compaction ');
  const day = 24 * 60 * minute;
  let now = reset - minute;
  const history = new QuotaHistory(home, () => now);
  const record = (window, observedAt) => history.record({
    provider: 'codex', status: 'available', observedAt: iso(observedAt), windows: [window],
  }, home);
  const completedResets = [reset - 7 * day, reset - 2 * day];
  const completed = completedResets.flatMap(cycleReset => [60, 30, 1].map((offset, index) =>
    quotaSample(primary((index + 1) * 10, cycleReset), iso(cycleReset - offset * minute))));
  const detailed = Array.from({ length: 330 }, (_, index) =>
    quotaSample(primary(55), iso(reset - (400 - index) * minute / 2)));
  await record(primary(10, completedResets[0]), completed[0].observedAt);
  const directory = join(home, 'quotas', 'history');
  const [file] = await readdir(directory);
  const path = join(directory, file);
  await writeFile(path, [...completed, ...detailed].map(sample => `${JSON.stringify(sample)}\n`).join(''));

  await record(primary(60), now);
  const persisted = async () => (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const expectedBoundaries = completed.filter(sample => sample.usedPercent !== 20);
  assert.deepEqual((await persisted()).filter(sample => completedResets.includes(sample.resetsAt)), expectedBoundaries);

  now = reset + 9 * day - minute;
  await record(primary(7, now + 60 * minute), now);
  const compacted = await persisted();
  assert.deepEqual(compacted.filter(sample => completedResets.includes(sample.resetsAt)), expectedBoundaries);
  assert.deepEqual(compacted.filter(sample => sample.resetsAt === reset), [
    detailed[0], quotaSample(primary(60), iso(reset - minute)),
  ]);
});

test('ordinary history samples append to a legacy JSONL file without rewriting previous lines', async t => {
  const home = await tempDirectory(t, 'AgentDeck quota append ');
  const history = new QuotaHistory(home, () => reset - minute);
  const record = (usedPercent, observedAt) => history.record({
    provider: 'codex', status: 'available', observedAt: iso(observedAt), windows: [primary(usedPercent)],
  }, home);
  await record(40, reset - 2 * minute);
  const directory = join(home, 'quotas', 'history');
  const [filename] = await readdir(directory);
  const path = join(directory, filename);
  const previous = '  ' + (await readFile(path, 'utf8')).trimEnd();
  await writeFile(path, previous);

  await record(41, reset - minute);
  assert.ok((await readFile(path, 'utf8')).startsWith(previous + '\n'));
  assert.deepEqual((await history.read('codex', home)).map(sample => sample.usedPercent), [40, 41]);
});

test('older quota history retains both cycle boundaries and keeps model pools separate', async t => {
  const home = await tempDirectory(t, 'AgentDeck quota boundaries ');
  const history = new QuotaHistory(home, () => reset);
  const oldReset = reset - 170 * 24 * 60 * minute;
  for (const [offset, gemini, claude] of [[60, 10, 90], [30, 20, 91], [1, 30, 92]]) {
    await history.record({
      provider: 'antigravity', status: 'available', observedAt: iso(oldReset - offset * minute),
      windows: [{ ...primary(gemini, oldReset), pool: 'gemini' }, { ...primary(claude, oldReset), pool: 'claude-gpt' }],
    }, home);
  }
  const rows = await history.read('antigravity', home);
  assert.deepEqual(rows.map(row => [row.pool, row.usedPercent]), [['gemini', 10], ['gemini', 30], ['claude-gpt', 90], ['claude-gpt', 92]]);
});

test('Codex quota collection and the Claude statusline record history through the CLI', async t => {
  const home = await tempDirectory(t, 'AgentDeck quota history CLI ');
  const env = fixtureEnvironment(home, { AGENTDECK_HOME: home, CODEX_HOME: join(home, 'codex'), CLAUDE_CONFIG_DIR: join(home, 'claude') });
  const cli = resolve(__dirname, '../dist/runtime/cli.js');
  const sessions = join(env.CODEX_HOME, 'sessions', '2026', '12', '01');
  const now = Date.now();
  const nextReset = now + 60 * minute;
  await mkdir(sessions, { recursive: true });
  await writeFile(join(sessions, 'rollout-history.jsonl'), JSON.stringify({
    timestamp: iso(now), type: 'event_msg', payload: { type: 'token_count', rate_limits: {
      primary: { used_percent: 42, window_minutes: 300, resets_at: nextReset },
    } },
  }));
  const codex = spawnSync(process.execPath, [cli, 'quotas'], { env, encoding: 'utf8', timeout: 8000 });
  assert.equal(codex.status, 0, codex.stderr);
  assert.equal(JSON.parse(codex.stdout).windows[0].usedPercent, 42);
  const claude = spawnSync(process.execPath, [cli, 'claude-statusline'], {
    env, encoding: 'utf8', timeout: 8000, input: JSON.stringify({ rate_limits: {
      five_hour: { used_percentage: 19, resets_at: iso(nextReset) },
    } }),
  });
  assert.equal(claude.stdout.trim(), 'Claude Code | 5h 19%');
  assert.equal(claude.status, 0, claude.stderr);
  const history = new QuotaHistory(home);
  assert.deepEqual((await history.read('codex', env.CODEX_HOME)).map(sample => sample.usedPercent), [42]);
  assert.deepEqual((await history.read('claude', env.CLAUDE_CONFIG_DIR)).map(sample => sample.usedPercent), [19]);
});

test('calculateQuotaPace tolerates minor floating-point dips without dropping weekly forecast', () => {
  const resetsAt = Date.UTC(2026, 11, 13, 12, 29, 35);
  const observedAt = resetsAt - 3.5 * 24 * 60 * minute;
  const history = [
    { kind: 'secondary', durationMinutes: 10_080, usedPercent: 77.3, resetsAt, observedAt: observedAt - 240 * minute, pool: 'gemini' },
    { kind: 'secondary', durationMinutes: 10_080, usedPercent: 93.3, resetsAt, observedAt: observedAt - 2 * minute, pool: 'gemini' },
  ];
  const window = { kind: 'secondary', durationMinutes: 10_080, usedPercent: 93.1, resetsAt: iso(resetsAt), pool: 'gemini' };
  const pace = calculateQuotaPace(window, iso(observedAt), history, observedAt);
  assert.ok(pace);
  assert.equal(pace.forecast?.kind, 'runs-out');
  assert.ok((pace.burnRatePerHour ?? 0) > 3);
});
