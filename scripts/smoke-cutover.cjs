const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdir, readFile, realpath, rename, stat, writeFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { parse } = require('smol-toml');
const { eventually, fixtureEnvironment, preloadLauncher, runCli } = require('../test/helpers/fixture.cjs');

async function verifyCutover(fixture, extension, nativeDesktop = false) {
  const root = join(fixture, 'cutover');
  const env = fixtureEnvironment(root);
  const release = runCli(join(extension, 'dist', 'runtime', 'cli.js'), env, ['runtime', 'install']);
  assert.equal(release.status, 0, release.stderr);
  const launcher = join(await realpath(env.AGENTDECK_HOME), 'launcher.cjs');
  const call = (args, options) => {
    const result = runCli(launcher, env, args, options);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  const old = join(root, 'legacy');
  const notifier = join(old, 'extensions', 'kamalpulaparthi.notifier-0.3.1', 'bin', 'notifier.js');
  const frenemy = join(old, 'frenemy', '2.0.0');
  const claudeBeat = join(frenemy, 'snitch', 'hooks', 'claude-beat.mjs');
  const claudeMcp = join(frenemy, 'tools', 'ask-claude-mcp.mjs');
  for (const file of [notifier, claudeBeat, claudeMcp]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '// Retired component fixture.\n');
  }
  const claudeConfig = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const codexConfig = join(env.CODEX_HOME, 'config.toml');
  await Promise.all([env.CLAUDE_CONFIG_DIR, env.CODEX_HOME].map(path => mkdir(path, { recursive: true })));
  const userHook = { type: 'command', command: 'my-completion-hook' };
  await writeFile(claudeConfig, JSON.stringify({
    hooks: {
      Stop: [{ matcher: 'fixture', hooks: [userHook, { type: 'command', command: `node "${notifier}" dispatch claude` }] }],
      SubagentStart: [{ hooks: [{ type: 'command', command: `node "${claudeBeat}" substart` }] }],
    },
  }));
  await writeFile(codexConfig, [
    '[mcp_servers.claude]', 'command = "node"', `args = [${JSON.stringify(claudeMcp)}]`,
    '[mcp_servers.notes]', 'url = "https://fixture.invalid/mcp"', '',
  ].join('\n'));

  const hookPlan = call(['hooks', 'plan', 'claude', '--replace-legacy']);
  assert.deepEqual(hookPlan.legacy.map(entry => entry.owner).sort(), ['Frenemy', 'Notifier']);
  const relayPlan = call(['mcp', 'plan', 'codex', '--replace-legacy']);
  assert.deepEqual(relayPlan.legacy, ['claude']);
  call(['hooks', 'apply', 'claude', '--replace-legacy']);
  call(['mcp', 'apply', 'codex', '--replace-legacy']);
  await rename(old, join(root, 'retired'));

  const claude = await readFile(claudeConfig, 'utf8');
  const codex = await readFile(codexConfig, 'utf8');
  assert.doesNotMatch(claude + codex, /frenemy|kamalpulaparthi\.notifier/i);
  const { hooks } = JSON.parse(claude);
  assert.deepEqual(hooks.Stop.find(group => group.matcher === 'fixture').hooks, [userHook]);
  const { mcp_servers: servers } = parse(codex);
  assert.deepEqual({ ...servers.notes }, { url: 'https://fixture.invalid/mcp' });
  assert.deepEqual(servers.claude.args.slice(1), ['mcp', 'claude']);
  assert.equal(servers.claude.args[0], launcher);
  const { command, args } = hooks.Stop.flatMap(group => group.hooks).find(hook => hook.args?.[0] === launcher);
  const toastLog = nativeDesktop ? undefined : await interceptDesktopCommands(root, env);
  await verifyDesktopDelivery(env, call, command, args, toastLog);
  console.log('AgentDeck verified fixture cutover and companion desktop delivery after VS Code exited.');
}

async function interceptDesktopCommands(root, env) {
  const toastLog = join(root, 'desktop.jsonl');
  const preload = join(root, 'desktop-fixture.cjs');
  env.AGENTDECK_TEST_TOAST_LOG = toastLog;
  await writeFile(preload, `
    if (process.argv[2] === 'deliver-alert') {
      const { appendFileSync } = require('node:fs');
      require('node:child_process').execFile = (executable, args, options, callback) => {
        appendFileSync(process.env.AGENTDECK_TEST_TOAST_LOG, JSON.stringify(executable) + '\\n');
        queueMicrotask(() => callback(null, '', ''));
      };
    }
  `);
  await preloadLauncher(env.AGENTDECK_HOME, preload);
  return toastLog;
}

async function verifyDesktopDelivery(env, call, command, args, toastLog) {
  const nativeDesktop = toastLog === undefined;
  if (nativeDesktop) console.log('Observe the Claude completion and two Codex reset notifications with sound enabled.');
  call(['alerts', 'settings', 'desktopEnabled=true', `sound=${nativeDesktop}`, 'minimumDurationSeconds=0', 'lowQuota=false']);
  try {
    await observeDesktopDelivery(env, call, command, args, toastLog);
    await waitForResetWatcher(env.AGENTDECK_HOME);
  } catch (error) {
    try {
      try {
        call(['alerts', 'settings', 'desktopEnabled=false']);
      } finally {
        await waitForResetWatcher(env.AGENTDECK_HOME);
      }
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Desktop cutover verification and watcher cleanup failed.',
        { cause: cleanupError });
    }
    throw error;
  }
}

async function observeDesktopDelivery(env, call, command, args, toastLog) {
  const nativeDesktop = toastLog === undefined;
  const completion = spawnSync(command, args, {
    env, encoding: 'utf8', windowsHide: true, timeout: 8000, input: JSON.stringify({
      hook_event_name: 'Stop', session_id: 'retired-components', turn_id: 'finished',
    }),
  });
  assert.ifError(completion.error);
  assert.equal(completion.status, 0, completion.stderr);

  const now = Date.now();
  const resetsAt = now + 2500;
  const sessions = join(env.CODEX_HOME, 'sessions', ...new Date(now).toISOString().slice(0, 10).split('-'));
  await mkdir(sessions, { recursive: true });
  await writeFile(join(sessions, 'rollout-cutover.jsonl'), JSON.stringify({
    timestamp: new Date(now).toISOString(), type: 'event_msg', payload: { type: 'token_count', rate_limits: {
      primary: { used_percent: 100, window_minutes: 300, resets_at: resetsAt },
      secondary: { used_percent: 100, window_minutes: 10080, resets_at: nativeDesktop ? resetsAt + 5000 : resetsAt },
    } },
  }));
  assert.equal(call(['quotas', 'codex']).status, 'available');
  const { readAlerts } = require('../dist/runtime/alerts/store');
  const history = await eventually(async () => {
    const { history: entries } = await readAlerts(env.AGENTDECK_HOME);
    const expected = entries.filter(alert => alert.category === 'completion' || alert.category === 'quotaReset');
    return expected.length === 3 && expected.every(alert => alert.delivery === 'sent') && expected;
  }, {
    attempts: nativeDesktop ? 400 : 200,
    message: 'The completion and both reset windows did not reach desktop delivery.',
  });
  assert.deepEqual(history.map(alert => alert.category).sort(), ['completion', 'quotaReset', 'quotaReset']);
  assert.deepEqual(history.filter(alert => alert.category === 'quotaReset').map(alert => alert.event.window).sort(),
    ['five-hour', 'weekly']);
  if (toastLog) {
    const commands = (await readFile(toastLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(commands.length, 3);
    assert.ok(commands.every(executable => /(?:powershell\.exe|osascript|notify-send)$/.test(executable)));
  }
}

async function waitForResetWatcher(home) {
  // The watcher may be asleep for up to 15 seconds before reading settings.
  await eventually(async () => {
    try {
      await stat(join(home, 'quota-reset-watcher.lock'));
      return false;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return true;
    }
  }, { attempts: 400, message: 'The reset watcher did not release its fixture lock.' });
}

module.exports = { verifyCutover };
