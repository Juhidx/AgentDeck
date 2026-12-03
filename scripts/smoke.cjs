const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createWriteStream } = require('node:fs');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { pipeline } = require('node:stream/promises');
const { parseArgs } = require('node:util');
const { openPromise } = require('yauzl');
const { cleanupOptions, fixtureEnvironment } = require('../test/helpers/fixture.cjs');

const root = resolve(__dirname, '..');
const scenarios = {
  core: 'Dashboard startup, quota and context, pace, masking, and recovery',
  runtime: 'Companion bootstrap and standalone account commands',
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
  try {
    const env = fixtureEnvironment(fixture, { AGENTDECK_SMOKE_ROOT: fixture, AGENTDECK_SMOKE_SCENARIOS: selection.join(',') });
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
  } finally {
    if (values.keep) console.log(`Kept smoke fixtures at ${fixture}`);
    else {
      const location = relative(resolve(tmpdir()), resolve(fixture));
      assert.ok(location && !isAbsolute(location) && !location.includes(sep) && location.startsWith('AgentDeck VS Code smoke '));
      await rm(fixture, cleanupOptions);
    }
  }
}

async function prepareFixtures(profile, env) {
  const { QuotaHistory } = require('../dist/runtime/quota-history');
  const { saveClaudeQuotas } = require('../dist/runtime/claude-quotas');
  const now = Date.now();
  const iso = millis => new Date(millis).toISOString();
  const day = iso(now).slice(0, 10);
  const sessions = join(env.CODEX_HOME, 'sessions', ...day.split('-'));
  await Promise.all([sessions, join(profile, 'User'), env.CLAUDE_CONFIG_DIR, env.ANTIGRAVITY_HOME, env.ANTIGRAVITY_CONFIG_DIR,
    env.CURSOR_HOME, env.KIMI_CODE_HOME, env.FLEET_DIR, env.GH_CONFIG_DIR, env.XDG_CONFIG_HOME]
    .map(path => mkdir(path, { recursive: true })));
  await writeFile(join(profile, 'User', 'settings.json'), JSON.stringify({
    'agentDeck.copilot.enable': false, 'agentDeck.refresh.activeIntervalMs': 300_000,
    'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'workbench.startupEditor': 'none',
  }));
  const reset = now + 90 * 60_000;
  const tokenCount = (timestamp, used, rate_limits) => JSON.stringify({
    timestamp: iso(timestamp), type: 'event_msg', payload: {
      type: 'token_count', info: { last_token_usage: { total_tokens: used }, model_context_window: 200_000 },
      ...(rate_limits && { rate_limits }),
    },
  });
  await writeFile(join(sessions, `rollout-${day}T08-00-00-context-1.jsonl`), [
    tokenCount(now, 50_000, { primary: { used_percent: 42, window_minutes: 300, resets_at: reset } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Review usage for reader@example.test' } }),
  ].join('\n'));
  await writeFile(join(sessions, `rollout-${day}T07-00-00-context-2.jsonl`), tokenCount(now - 60_000, 20_000));
  await new QuotaHistory(env.AGENTDECK_HOME).record({
    provider: 'codex', status: 'available', observedAt: iso(now - 30 * 60_000),
    windows: [{ kind: 'primary', usedPercent: 30, durationMinutes: 300, resetsAt: iso(reset) }],
  }, env.CODEX_HOME);
  await saveClaudeQuotas({
    observedAt: iso(now), replaceWindows: true, context: { usedPercent: 37, capacityTokens: 200_000 },
    windows: [
      { kind: 'primary', usedPercent: 65, durationMinutes: 300, resetsAt: iso(reset) },
      { kind: 'secondary', usedPercent: 89, durationMinutes: 10_080, resetsAt: iso(now + 4 * 24 * 60 * 60_000) },
    ],
  }, env.AGENTDECK_HOME, env.CLAUDE_CONFIG_DIR);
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
  if (status !== 0 || !stdout.split(/\r?\n/).includes('AgentDeck smoke passed.')) {
    process.stderr.write(stderr);
    throw new Error(`VS Code smoke did not complete (status ${status ?? signal}).`);
  }
}

main().catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
