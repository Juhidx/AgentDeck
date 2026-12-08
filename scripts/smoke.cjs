const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createWriteStream } = require('node:fs');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { pipeline } = require('node:stream/promises');
const { parseArgs } = require('node:util');
const { openPromise } = require('yauzl');
const { cleanupOptions, eventually, fixtureEnvironment } = require('../test/helpers/fixture.cjs');

const root = resolve(__dirname, '..');
const scenarios = {
  core: 'Dashboard startup, quota and context, pace, masking, and recovery',
  runtime: 'Companion commands and Relay survival after VS Code exits',
  providers: 'Antigravity hub and accounts, usage grants, and Copilot Premium requests',
  live: 'Activity and alerts, title settings, transcript workers, and Fleet dismissal',
  accounts: 'Saved quotas, account switching, policy, alerts, and account drawer actions',
};

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { code: { type: 'string' }, list: { type: 'boolean' }, keep: { type: 'boolean' } },
  });
  if (values.list) {
    for (const [name, description] of Object.entries(scenarios)) console.log(`${name.padEnd(10)} ${description}`);
    return;
  }
  const selection = positionals.length ? positionals : Object.keys(scenarios);
  const unknown = selection.find(name => !Object.hasOwn(scenarios, name));
  assert.equal(unknown, undefined, `Unknown scenario ${unknown}. Use --list to see the available scenarios.`);
  const code = values.code ?? process.env.AGENTDECK_VSCODE ?? (process.platform === 'win32' ? 'Code.exe' : 'code');
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(code)) {
    throw new Error('Pass the path to Code.exe with --code when running smoke tests on Windows.');
  }
  const fixture = await mkdtemp(join(tmpdir(), 'AgentDeck VS Code smoke '));
  const env = fixtureEnvironment(fixture, { AGENTDECK_SMOKE_ROOT: fixture, AGENTDECK_SMOKE_SCENARIOS: selection.join(',') });
  try {
    const profile = join(fixture, 'profile');
    const extensions = join(fixture, 'extensions');
    const extension = join(fixture, 'extension');
    await mkdir(extensions);
    await prepareFixtures(profile, env);
    await extractVsix(extension);
    console.log(`Running packaged VS Code smoke from ${fixture}`);
    await runHost(code, [
      '--user-data-dir', profile, '--extensions-dir', extensions,
      '--extensionDevelopmentPath', extension, '--extensionTestsPath', join(root, 'test', 'vscode-smoke.cjs'),
      '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-gpu',
    ], env);
    if (selection.includes('runtime')) await verifyRelayAfterHost(fixture, env.FLEET_DIR);
    console.log('AgentDeck smoke passed.');
  } finally {
    if (selection.includes('runtime')) await releaseRelayAfterHost(fixture, env.FLEET_DIR).catch(() => undefined);
    if (values.keep) console.log(`Kept smoke fixtures at ${fixture}`);
    else {
      const location = relative(resolve(tmpdir()), resolve(fixture));
      assert.ok(location && !isAbsolute(location) && !location.includes(sep) && location.startsWith('AgentDeck VS Code smoke '));
      await rm(fixture, cleanupOptions);
    }
  }
}

async function verifyRelayAfterHost(fixture, fleetDirectory) {
  const { relayRunParts } = require('../dist/runtime/relay-metadata');
  const { FleetJobReader } = require('../dist/runtime/sources/fleet');
  const workspace = join(fixture, 'extension host Relay fixture');
  const jobId = await readFile(join(workspace, 'relay-after-host'), 'utf8');
  assert.match(jobId, /^[a-f0-9]{16}$/);
  const fleet = new FleetJobReader(fleetDirectory);
  const [active] = await fleet.readRelayJobs({ workspace, jobId });
  assert.equal(active?.status, 'running');
  assert.equal(active.timeoutSeconds, 0);
  await writeFile(join(workspace, 'release-after-vscode'), '', { flag: 'wx' });
  const finished = await eventually(async () => {
    const [job] = await fleet.readRelayJobs({ workspace, jobId });
    return job?.finishedAt && job;
  }, { message: 'Relay worker did not finish after VS Code exited.' });
  assert.equal(finished.status, 'completed');
  assert.equal(finished.quiescence?.state, 'verified_stopped');
  assert.equal((await readFile(join(workspace, ...relayRunParts, jobId, 'stdout.log'), 'utf8')).trim(),
    'Relay finished after VS Code exited');
  console.log('AgentDeck verified that a silent Relay worker survived the VS Code host exit.');
}

async function releaseRelayAfterHost(fixture, fleetDirectory) {
  const { FleetJobReader } = require('../dist/runtime/sources/fleet');
  const workspace = join(fixture, 'extension host Relay fixture');
  const marker = join(workspace, 'relay-after-host');
  const jobId = await readFile(marker, 'utf8').catch(() => undefined);
  await writeFile(join(workspace, 'release-after-vscode'), '', { flag: 'wx' }).catch(() => undefined);
  const fleet = new FleetJobReader(fleetDirectory);
  const filter = jobId && /^[a-f0-9]{16}$/.test(jobId) ? { workspace, jobId } : { workspace };
  await eventually(async () => {
    const jobs = await fleet.readRelayJobs(filter);
    return jobs.every(job => Boolean(job.finishedAt));
  }, { attempts: 100, interval: 50, message: 'Timed out releasing smoke Relay worker.' }).catch(() => undefined);
}

async function prepareFixtures(profile, env) {
  const { QuotaHistory } = require('../dist/runtime/quota-history');
  const { normalizeClaudeStatusline, saveClaudeQuotas } = require('../dist/runtime/claude-quotas');
  const now = Date.now();
  const iso = millis => new Date(millis).toISOString();
  const day = iso(now).slice(0, 10);
  const sessions = join(env.CODEX_HOME, 'sessions', ...day.split('-'));
  await Promise.all([sessions, join(profile, 'User'), env.CLAUDE_CONFIG_DIR, env.ANTIGRAVITY_HOME, env.ANTIGRAVITY_CONFIG_DIR,
    env.CURSOR_HOME, env.KIMI_CODE_HOME, env.FLEET_DIR, env.GH_CONFIG_DIR, env.XDG_CONFIG_HOME]
    .map(path => mkdir(path, { recursive: true })));
  await writeFile(join(profile, 'User', 'settings.json'), JSON.stringify({
    'agentDeck.copilot.enable': false, 'agentDeck.refresh.activeIntervalMs': 300_000,
    'quotaNexus.copilot.enable': true, 'quotaNexus.refresh.activeInterval': 120_000, 'quotaNexus.statusBar.format': 'compact',
    'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'workbench.startupEditor': 'none',
  }));
  await prepareQuotaNexusHistory(profile, env, now);
  const reset = now + 90 * 60_000;
  const tokenCount = (timestamp, used, rate_limits) => JSON.stringify({
    timestamp: iso(timestamp), type: 'event_msg', payload: {
      type: 'token_count', info: { last_token_usage: { total_tokens: used }, model_context_window: 200_000 },
      ...(rate_limits && { rate_limits }),
    },
  });
  await writeFile(join(sessions, `rollout-${day}T08-00-00-context-1.jsonl`), [
    JSON.stringify({ timestamp: iso(now - 1000), type: 'turn_context', payload: { model: 'gpt-fixture', effort: 'high' } }),
    tokenCount(now, 50_000, { primary: { used_percent: 42, window_minutes: 300, resets_at: reset } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Review usage for reader@example.test' } }),
  ].join('\n'));
  await writeFile(join(sessions, `rollout-${day}T07-00-00-context-2.jsonl`), tokenCount(now - 60_000, 20_000));
  await new QuotaHistory(env.AGENTDECK_HOME).record({
    provider: 'codex', status: 'available', observedAt: iso(now - 30 * 60_000),
    windows: [{ kind: 'primary', usedPercent: 30, durationMinutes: 300, resetsAt: iso(reset) }],
  }, env.CODEX_HOME);
  await saveClaudeQuotas(normalizeClaudeStatusline({
    model: { display_name: 'Sonnet 4.6' }, effort: { level: 'high' },
    context_window: { used_percentage: 37, context_window_size: 200_000,
      current_usage: { input_tokens: 54_000, cache_creation_input_tokens: 10_000, cache_read_input_tokens: 10_000 } },
    rate_limits: {
      five_hour: { used_percentage: 65, resets_at: iso(reset) },
      seven_day: { used_percentage: 89, resets_at: iso(now + 4 * 24 * 60 * 60_000) },
    },
  }, now), env.AGENTDECK_HOME, env.CLAUDE_CONFIG_DIR);
}

async function prepareQuotaNexusHistory(profile, env, now) {
  let sqlite;
  try { sqlite = require('node:sqlite'); } catch { return; }
  const globalStorage = join(profile, 'User', 'globalStorage');
  await mkdir(globalStorage);
  const db = new sqlite.DatabaseSync(join(globalStorage, 'state.vscdb'));
  try {
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('quota-nexus.quota-nexus', JSON.stringify({
      'nexus.history.v1': { 'cx:cx-5-hour': [[now - 45 * 60_000, 76]] },
    }));
    env.AGENTDECK_SMOKE_QUOTA_NEXUS_HISTORY = '1';
  } finally {
    db.close();
  }
}

async function extractVsix(destination) {
  const zip = await openPromise(join(root, 'dist', 'agentdeck.vsix'));
  try {
    for await (const entry of zip.eachEntry()) {
      if (!entry.fileName.startsWith('extension/') || entry.fileName.endsWith('/')) continue;
      const file = resolve(destination, entry.fileName.slice('extension/'.length));
      const inside = relative(destination, file);
      assert.ok(inside && !isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${sep}`),
        `Invalid VSIX entry ${entry.fileName}`);
      await mkdir(dirname(file), { recursive: true });
      await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(file, { flags: 'wx' }));
    }
  } finally {
    zip.close();
  }
}

async function runHost(code, args, env) {
  const child = spawn(code, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-200_000); });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-200_000); });
  const [status, signal] = await once(child, 'close');
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('AgentDeck ')) console.log(line);
  }
  if (status !== 0 || !stdout.split(/\r?\n/).includes('AgentDeck extension host smoke passed.')) {
    process.stderr.write(stderr);
    throw new Error(`VS Code smoke did not complete (status ${status ?? signal}).`);
  }
}

main().catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
