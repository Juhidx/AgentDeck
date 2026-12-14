const assert = require('node:assert/strict');
const { fixtureEnvironment, tempDirectory } = require('./helpers/fixture.cjs');
const { spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const { mkdir, readFile, writeFile } = fs;

const { basename, dirname, join, resolve } = require('node:path');
const { test } = require('node:test');
const { claudeQuotaPath, normalizeClaudeStatusline, readClaudeQuotas, saveClaudeQuotas } = require('../dist/runtime/claude-quotas');
const { readAlerts } = require('../dist/runtime/alerts/store');
const { processDueQuotaResets } = require('../dist/runtime/quota-reset-watcher');
const { readQuotaResets, rememberQuotaResets } = require('../dist/runtime/quota-resets');

const cli = resolve(__dirname, '../dist/runtime/cli.js');

async function temporaryHomes(t) {
  const root = await tempDirectory(t, "AgentDeck's Claude limits ");
  const env = fixtureEnvironment(root, { AGENTDECK_HOME: join(root, 'agentdeck'), CLAUDE_CONFIG_DIR: join(root, 'claude home') });
  await mkdir(env.CLAUDE_CONFIG_DIR);
  return env;
}

function run(program, args, env, input) {
  const result = spawnSync(program, args, { env, input, encoding: 'utf8', timeout: 8000, windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function cliJson(env, ...args) {
  return JSON.parse(run(process.execPath, [cli, ...args], env));
}

test('a transient Claude quota read failure preserves windows and context', async t => {
  const { AGENTDECK_HOME: home, CLAUDE_CONFIG_DIR: profile } = await temporaryHomes(t);
  const path = claudeQuotaPath(home, profile);
  const now = Date.now();
  const full = normalizeClaudeStatusline({
    rate_limits: { five_hour: { used_percentage: 40 } },
    context_window: { used_percentage: 25 },
  }, now);
  const update = normalizeClaudeStatusline({ context_window: { used_percentage: 50 } }, now + 1000);
  await saveClaudeQuotas(full, home, profile);
  const original = await readFile(path);
  const realOpen = fs.open;
  const open = t.mock.method(fs, 'open', async (target, ...args) => {
    if (target === path) throw Object.assign(new Error('Fixture file in use'), { code: 'EBUSY' });
    return realOpen(target, ...args);
  });
  await assert.rejects(saveClaudeQuotas(update, home, profile), { code: 'EBUSY' });
  open.mock.restore();
  assert.deepEqual(await readFile(path), original);
  await saveClaudeQuotas(update, home, profile);
  const merged = await readClaudeQuotas(home, profile);
  assert.deepEqual(merged.windows, full.windows);
  assert.equal(merged.context.usedPercent, 50);

  await writeFile(path, '{partial');
  assert.equal(await saveClaudeQuotas(update, home, profile), true);
  const copies = (await fs.readdir(dirname(path))).filter(name => name.startsWith(`${basename(path)}.corrupt-`));
  assert.equal(copies.length, 1);
  assert.equal(await readFile(join(dirname(path), copies[0]), 'utf8'), '{partial');
});

test('normalizes documented Claude status line fields and keeps unavailable windows separate from context', () => {
  const now = Date.UTC(2026, 10, 30);
  const reset = (now + 60_000) / 1000;
  const reading = normalizeClaudeStatusline({
    rate_limits: {
      five_hour: { used_percentage: 42.5, resets_at: reset },
      seven_day: { used_percentage: '91', resets_at: reset },
    },
    context_window: { used_percentage: 37, context_window_size: 200_000 },
    workspace: { current_dir: 'fixture private path' },
  }, now);
  assert.deepEqual(reading, {
    provider: 'claude', status: 'available', observedAt: new Date(now).toISOString(),
    windows: [{ kind: 'primary', durationMinutes: 300, usedPercent: 42.5, resetsAt: new Date(reset * 1000).toISOString() }],
    replaceWindows: true,
    context: { usedPercent: 37, capacityTokens: 200_000 },
  });
  assert.deepEqual(normalizeClaudeStatusline({ context_window: { used_percentage: 0 } }, now).windows, []);
  assert.equal(normalizeClaudeStatusline({ context_window: { used_percentage: null } }, now).context, null);
  assert.equal(normalizeClaudeStatusline({ rate_limits: { spend_limit: { used_percentage: 23 } } }, now), undefined);
  const invalid = normalizeClaudeStatusline({
    model: { display_name: 'owner@example.test' }, effort: { level: 'not-an-effort' },
    context_window: { used_percentage: 37, context_window_size: 200_000, total_input_tokens: 74_000,
      current_usage: { input_tokens: 40_000, cache_read_input_tokens: 10_000 } },
  }, now);
  assert.deepEqual(invalid.context, { usedPercent: 37, capacityTokens: 200_000 });
});

test('generated status line opens the stable launcher, captures readings and preserves Claude settings', async t => {
  const env = await temporaryHomes(t);
  const settingsFile = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const originalSettings = '{"statusLine":{"type":"command","command":"custom-status"}}';
  await writeFile(settingsFile, originalSettings);
  cliJson(env, 'runtime', 'install');
  const { statusLine } = cliJson(env, 'claude-statusline', 'config');
  assert.equal(statusLine.type, 'command');
  const reset = Math.floor(Date.now() / 1000) + 300;
  const payload = JSON.stringify({
    session_id: 'statusline-session',
    model: { display_name: 'Sonnet 4.6' }, effort: { level: 'high' },
    rate_limits: { five_hour: { used_percentage: 65, resets_at: reset }, seven_day: { used_percentage: 89, resets_at: reset } },
    context_window: { used_percentage: 37, context_window_size: 200_000,
      current_usage: { input_tokens: 54_000, cache_creation_input_tokens: 10_000, cache_read_input_tokens: 10_000, output_tokens: 900 } },
    cwd: 'fixture private directory', transcript_path: 'fixture private transcript',
  });
  const windows = process.platform === 'win32';
  const shell = windows ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/sh';
  const shellArgs = windows ? ['-NoProfile', '-NonInteractive', '-Command', statusLine.command] : ['-c', statusLine.command];
  assert.equal(run(shell, shellArgs, env, payload).trim(), 'Claude Code | 5h 65% | 7d 89% | Context 37%');
  if (windows && process.env.ProgramFiles) {
    const gitBash = join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe');
    if (existsSync(gitBash)) {
      assert.equal(run(gitBash, ['-c', statusLine.command], env, payload).trim(), 'Claude Code | 5h 65% | 7d 89% | Context 37%');
    }
  }

  const snapshot = cliJson(env, 'quotas', 'claude');
  assert.equal(snapshot.windows.length, 2);
  assert.deepEqual(snapshot.context, { usedPercent: 37, capacityTokens: 200_000, sessionId: 'statusline-session',
    usedTokens: 74_000, model: 'Sonnet 4.6', reasoningEffort: 'high',
    observedAt: snapshot.observedAt });
  assert.doesNotMatch(JSON.stringify(snapshot), /fixture private/);
  const schedules = await readQuotaResets(env.AGENTDECK_HOME);
  assert.deepEqual(schedules.map(entry => [entry.provider, entry.window]), [['claude', 'five-hour'], ['claude', 'weekly']]);
  assert.equal(await readFile(settingsFile, 'utf8'), originalSettings);

  run(process.execPath, [cli, 'claude-statusline'], env,
    JSON.stringify({ rate_limits: {
      five_hour: { used_percentage: 66, resets_at: reset },
      seven_day: { used_percentage: 89, resets_at: reset },
    } }));
  const quotaOnlyUpdate = cliJson(env, 'quotas', 'claude');
  assert.deepEqual(quotaOnlyUpdate.context, snapshot.context);
  assert.ok(quotaOnlyUpdate.observedAt > snapshot.context.observedAt);

  const malformed = run(process.execPath, [cli, 'claude-statusline'], env, '{invalid');
  assert.equal(malformed.trim(), 'Claude Code');
  run(process.execPath, [cli, 'claude-statusline'], env, '{"context_window":{"used_percentage":null}}');
  const cleared = cliJson(env, 'quotas', 'claude');
  assert.equal(cleared.context, undefined);
  assert.equal(cleared.windows.length, 2);
  run(process.execPath, [cli, 'claude-statusline'], env, JSON.stringify({ rate_limits: { five_hour: { used_percentage: 66, resets_at: reset * 1000 } } }));
  assert.deepEqual(cliJson(env, 'quotas', 'claude').windows.map(window => [window.kind, window.resetsAt]), [['primary', new Date(reset * 1000).toISOString()]]);
  run(process.execPath, [cli, 'claude-statusline'], env, JSON.stringify({ rate_limits: { seven_day: { used_percentage: 10, resets_at: new Date(reset * 1000).toISOString() } } }));
  assert.deepEqual(cliJson(env, 'quotas', 'claude').windows.map(window => [window.kind, window.resetsAt]), [['secondary', new Date(reset * 1000).toISOString()]]);
  assert.equal(cliJson({ ...env, CLAUDE_CONFIG_DIR: join(env.CLAUDE_CONFIG_DIR, 'another profile') }, 'quotas', 'claude').status, 'no-data');
});

test('Claude and legacy Codex reset schedules with the same deadline produce independent alerts', async t => {
  const env = await temporaryHomes(t);
  const now = Date.now();
  const reset = now + 5000;
  const home = env.AGENTDECK_HOME;
  const snapshot = {
    provider: 'codex', status: 'available', observedAt: new Date(now).toISOString(), windows: [
      { kind: 'primary', durationMinutes: 300, usedPercent: 50, resetsAt: new Date(reset).toISOString() },
    ],
  };
  await rememberQuotaResets(snapshot, env.CLAUDE_CONFIG_DIR, home, now);
  const file = join(home, 'quota-resets.json');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  delete stored[0].provider;
  await writeFile(file, JSON.stringify(stored));
  await rememberQuotaResets({ ...snapshot, provider: 'claude' }, env.CLAUDE_CONFIG_DIR, home, now);
  await processDueQuotaResets(home, reset);
  await processDueQuotaResets(home, reset + 100);
  const history = (await readAlerts(home)).history;
  assert.deepEqual(history.map(entry => entry.event.provider).sort(), ['claude', 'codex']);
  assert.equal(new Set(history.map(entry => entry.id)).size, 2);
});
