const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { parseArgs } = require('node:util');
const { cleanupOptions, eventually, fixtureEnvironment, runCli } = require('../test/helpers/fixture.cjs');
const { extractVsix } = require('./extract-vsix.cjs');
const { verifyCutover } = require('./smoke-cutover.cjs');

const root = resolve(__dirname, '..');
const scenarios = {
  core: 'Dashboard startup, quota and context, pace, masking, and recovery',
  analytics: 'Usage Analytics editor opens once and indexes the isolated Codex fixture',
  runtime: 'Companion commands and Relay survival after VS Code exits',
  upgrade: 'Packaged activation upgrades an older companion without rewriting provider hooks',
  cutover: 'Legacy fixture retirement and completion and quota reset delivery after VS Code exits',
  providers: 'Antigravity hub and accounts, usage grants, and Copilot Premium requests',
  live: 'Activity and alerts, title settings, transcript workers, and Fleet dismissal',
  accounts: 'Saved quotas, account switching, policy, alerts, and account drawer actions',
};

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { download: { type: 'boolean' }, code: { type: 'string' }, list: { type: 'boolean' }, keep: { type: 'boolean' }, 'native-desktop': { type: 'boolean' } },
  });
  if (values.list) {
    for (const [name, description] of Object.entries(scenarios)) console.log(`${name.padEnd(10)} ${description}`);
    return;
  }
  const selection = positionals.length ? positionals : Object.keys(scenarios);
  const unknown = selection.find(name => !Object.hasOwn(scenarios, name));
  assert.equal(unknown, undefined, `Unknown scenario ${unknown}. Use --list to see the available scenarios.`);
  assert.ok(!values['native-desktop'] || selection.includes('cutover'), '--native-desktop requires the cutover scenario.');
  assert.ok(!(values.download && values.code), 'Choose either --download or --code.');
  // Keep the macOS test profile short enough for Electron's Unix socket names.
  const scratch = values.download && process.platform === 'darwin' ? '/private/tmp' : tmpdir();
  const fixture = await mkdtemp(join(scratch, 'AgentDeck VS Code smoke '));
  const env = fixtureEnvironment(fixture, { AGENTDECK_SMOKE_ROOT: fixture, AGENTDECK_SMOKE_SCENARIOS: selection.join(',') });
  try {
    const code = await resolveHost(values, fixture);
    const profile = join(fixture, 'profile');
    const extensions = join(fixture, 'extensions');
    const extension = join(fixture, 'extension');
    await mkdir(extensions);
    const upgrade = selection.includes('upgrade') ? await prepareRuntimeUpgrade(fixture, env) : undefined;
    await prepareFixtures(profile, env);
    await extractVsix(join(root, 'dist', 'agentdeck.vsix'), extension);
    console.log(`Running packaged VS Code smoke from ${fixture}`);
    await runHost(code, [
      // Hosted Ubuntu restricts user namespaces and the downloaded archive has no setuid helper.
      // Limit this Electron test flag to the disposable GitHub runner and downloaded fixture host.
      ...(values.download && process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true' ? ['--no-sandbox'] : []),
      ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
      '--disable-updates', '--new-window',
      '--user-data-dir', profile, '--extensions-dir', extensions,
      '--extensionDevelopmentPath', extension, '--extensionTestsPath', join(root, 'test', 'vscode-smoke.cjs'),
      '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-gpu',
    ], env);
    if (selection.includes('runtime')) await verifyRelayAfterHost(fixture, env.FLEET_DIR);
    if (upgrade) await verifyRuntimeUpgrade(upgrade, env, extension);
    if (selection.includes('cutover')) await verifyCutover(fixture, extension, values['native-desktop']);
    console.log('AgentDeck smoke passed.');
  } finally {
    if (selection.includes('runtime')) await releaseRelayAfterHost(fixture, env.FLEET_DIR).catch(() => undefined);
    if (values.keep) console.log(`Kept smoke fixtures at ${fixture}`);
    else {
      const location = relative(resolve(scratch), resolve(fixture));
      assert.ok(location && !isAbsolute(location) && !location.includes(sep) && location.startsWith('AgentDeck VS Code smoke '));
      await rm(fixture, cleanupOptions);
    }
  }
}

async function resolveHost(values, fixture) {
  let downloaded = values.download
    ? await require('@vscode/test-electron').downloadAndUnzipVSCode({ version: '1.151.1', cachePath: join(fixture, 'host') })
    : undefined;
  if (downloaded && process.platform === 'darwin') {
    // The test downloader assumes Electron, but recent bundles use the product name.
    const binaries = dirname(downloaded);
    const executable = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-',
      join(dirname(binaries), 'Info.plist')], { encoding: 'utf8' }).trim();
    assert.ok(executable && basename(executable) === executable);
    downloaded = join(binaries, executable);
  }
  const code = downloaded ?? values.code ?? process.env.AGENTDECK_VSCODE ?? (process.platform === 'win32' ? 'Code.exe' : 'code');
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(code)) {
    throw new Error('Pass the path to Code.exe with --code when running smoke tests on Windows.');
  }
  return code;
}

async function prepareRuntimeUpgrade(fixture, env) {
  const previous = join(fixture, 'previous runtime package');
  await mkdir(join(previous, 'dist'), { recursive: true });
  for (const directory of ['runtime', 'shared']) {
    await cp(join(root, 'dist', directory), join(previous, 'dist', directory), { recursive: true });
  }
  await rm(join(previous, 'dist', 'runtime', 'hook-dispatch.js'), { force: true });
  for (const file of ['LICENSE', 'THIRD-PARTY-NOTICES.md']) {
    await copyFile(join(root, file), join(previous, file));
  }
  const version = '0.0.0';
  await writeFile(join(previous, 'package.json'), JSON.stringify({ version }));
  const cli = join(previous, 'dist', 'runtime', 'cli.js');
  const installation = runCli(cli, env, ['runtime', 'install']);
  assert.equal(installation.status, 0, installation.stderr);
  const { release } = JSON.parse(installation.stdout);
  const launcher = join(env.AGENTDECK_HOME, 'launcher.cjs');
  const existing = runCli(launcher, env, ['--version']);
  assert.equal(existing.status, 0, existing.stderr);
  assert.equal(existing.stdout.trim(), version);

  const hookHomes = {
    codex: join(env.CODEX_HOME, 'hooks.json'),
    claude: join(env.CLAUDE_CONFIG_DIR, 'settings.json'),
    antigravity: join(env.ANTIGRAVITY_CONFIG_DIR, 'hooks.json'),
    cursor: join(env.CURSOR_HOME, 'hooks.json'),
    kimi: join(env.KIMI_CODE_HOME, 'config.toml'),
  };
  const hooks = [];
  for (const [provider, path] of Object.entries(hookHomes)) {
    const result = runCli(launcher, env, ['hooks', 'apply', provider]);
    assert.equal(result.status, 0, result.stderr);
    hooks.push([path, await readFile(path)]);
  }
  return { release, launcher, hooks };
}

async function verifyRuntimeUpgrade(previous, env, extension) {
  const current = JSON.parse(await readFile(join(env.AGENTDECK_HOME, 'runtime', 'current.json'), 'utf8'));
  const expectedVersion = require('../package.json').version;
  assert.equal(current.version, expectedVersion);
  assert.notEqual(current.release, previous.release);
  const installed = runCli(previous.launcher, env, ['--version']);
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(installed.stdout.trim(), expectedVersion);
  for (const [path, original] of previous.hooks) {
    assert.deepEqual(await readFile(path), original, `Packaged upgrade changed provider hook config ${path}`);
  }
  const release = join(env.AGENTDECK_HOME, 'runtime', 'releases', current.release);
  const dispatcher = 'dist/runtime/hook-dispatch.js';
  assert.deepEqual(await readFile(join(release, dispatcher)), await readFile(join(extension, dispatcher)));
  const artifacts = [
    'LICENSE', 'THIRD-PARTY-NOTICES.md',
    'dist/runtime/vendor/jsonc-parser/LICENSE', 'dist/runtime/vendor/smol-toml/LICENSE',
    'dist/runtime/relay/native/LICENSE', 'dist/runtime/relay/native/windows-job-supervisor.cs',
  ];
  for (const asset of artifacts) {
    assert.deepEqual(await readFile(join(release, asset)), await readFile(join(root, asset)), asset);
  }
  console.log('AgentDeck verified the packaged runtime upgrade, unchanged provider hooks, and staged attribution.');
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

async function runHost(code, args, env) {
  const child = spawn(code, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000, killSignal: 'SIGKILL' });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-200_000); });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-200_000); });
  // macOS helpers may retain the pipes after the test host exits.
  const closed = new Promise(resolve => child.once('close', resolve));
  const [status, signal] = await once(child, 'exit');
  await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 1000).unref())]);
  child.stdout.destroy();
  child.stderr.destroy();
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('AgentDeck ')) console.log(line);
  }
  if (status !== 0 || !stdout.split(/\r?\n/).includes('AgentDeck extension host smoke passed.')) {
    process.stderr.write(stdout.slice(-4000));
    process.stderr.write(stderr);
    throw new Error(`VS Code smoke did not complete (status ${status ?? signal}).`);
  }
}

main().catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
