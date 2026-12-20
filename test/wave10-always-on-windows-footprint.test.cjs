const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const { test } = require('node:test');
const { updateAlertSettings } = require('../dist/runtime/alerts/store');
const { matchesPosixArguments, matchesWindowsShellArguments } = require('../dist/runtime/command-line');
const { dispatchCompanion, runCompanionCommand } = require('../dist/runtime/companion-dispatch');
const { activityChangeStamp, eventChangePath, publishActivityChange, storeEvent } = require('../dist/runtime/event-store');
const { hasFocusedEditor, watchFocusSettings } = require('../dist/runtime/focus');
const { installRuntime, launcherPath } = require('../dist/runtime/install');
const { withFileLock } = require('../dist/runtime/locks');
const { clearProcessStartedAtCache, processStartedAt } = require('../dist/runtime/processes');
const { rememberQuotaResets } = require('../dist/runtime/quota-resets');
const { clearQuotaResetWatcherStartCache, QuotaResetWatcher, startQuotaResetWatcher, watchQuotaResets } = require('../dist/runtime/quota-reset-watcher');
const { activityPanel, manualClock, tempHome } = require('./helpers/activity.cjs');
const { eventually, fixtureEnvironment, tempDirectory, withEnvOverrides } = require('./helpers/fixture.cjs');
const { EventEmitter, loadExtensionModule } = require('./helpers/vscode.cjs');

test('Wave 10 P0-1: QuotaResetWatcher caches unchanged files across wakeups and wakes early on alert change', async t => {
  const home = await tempDirectory(t, 'AgentDeck Wave10 watcher ');
  const codexHome = join(home, 'codex');
  await updateAlertSettings({ desktopEnabled: true, quotaReset: true }, home);
  const now = Date.now();
  await rememberQuotaResets({
    provider: 'codex',
    status: 'available',
    observedAt: new Date(now).toISOString(),
    windows: [
      { kind: 'primary', durationMinutes: 300, resetsAt: new Date(now + 6 * 3_600_000).toISOString(), usedPercent: 50 },
    ],
  }, codexHome, home, now);

  const alertsFile = join(home, 'alerts.json');
  const scheduleFile = join(home, 'quota-resets.json');
  let alertsOpens = 0;
  let scheduleOpens = 0;
  const realOpen = fs.open;
  let counting = true;
  t.mock.method(fs, 'open', async (path, ...args) => {
    if (counting && path === alertsFile) alertsOpens++;
    if (counting && path === scheduleFile) scheduleOpens++;
    return realOpen(path, ...args);
  });

  // 1) Repeated ticks with unchanged file stamps must perform 0 additional opens.
  let virtualNow = now;
  let waits = 0;
  const watcher = new QuotaResetWatcher(home, {
    clock: () => virtualNow,
    wait: async ms => {
      waits++;
      assert.equal(ms, 45_000, 'idle watcher sleep should align with 45s lease cadence');
      assert.equal(alertsOpens, 1, 'idle wakeups must not reopen alerts.json');
      assert.equal(scheduleOpens, 1, 'idle wakeups must not reopen quota-resets.json');
      virtualNow += ms;
      if (waits >= 3) {
        counting = false;
        try {
          await updateAlertSettings({ quotaReset: false }, home);
        } finally {
          counting = true;
        }
      }
    },
  });
  await watcher.watch();
  assert.equal(waits, 3);
  assert.equal(alertsOpens, 2, 'alerts.json should be opened once initially and once after update, not on every idle wakeup');
  assert.equal(scheduleOpens, 1, 'quota-resets.json should be opened only once when unchanged across 3 idle wakeups');

  // 2) Real watchQuotaResets uses fs.watch to wake promptly when alerts are disabled instead of waiting 45s.
  await updateAlertSettings({ desktopEnabled: true, quotaReset: true }, home);
  const startedAt = Date.now();
  const running = watchQuotaResets(home);
  await eventually(async () => Boolean(await fs.lstat(join(home, 'quota-reset-watcher.lock')).catch(() => undefined)));
  await updateAlertSettings({ quotaReset: false }, home);
  await running;
  assert.ok(Date.now() - startedAt < 10_000, 'fs.watch-backed watcher must wake promptly on alerts.json update');
});

test('Wave 10 P0-1: launcher routes companion commands through lean companion-dispatch.js', async t => {
  const root = await tempDirectory(t, 'AgentDeck Wave10 companion ');
  const env = fixtureEnvironment(root);
  await installRuntime(process.execPath, env.AGENTDECK_HOME);

  const bundlePath = join(__dirname, '..', 'dist', 'runtime', 'companion-dispatch.js');
  const bundleSource = await fs.readFile(bundlePath, 'utf8');
  assert.ok(Buffer.byteLength(bundleSource) < 100_000, `companion-dispatch.js should stay lean (got ${Buffer.byteLength(bundleSource)} bytes)`);
  assert.doesNotMatch(bundleSource, /smol-toml|jsonc-parser/);

  const statusline = childProcess.spawnSync(process.execPath, [launcherPath(env.AGENTDECK_HOME), 'claude-statusline', 'config'], {
    env, encoding: 'utf8', timeout: 8000, windowsHide: true,
  });
  assert.equal(statusline.status, 0, statusline.stderr);
  const parsed = JSON.parse(statusline.stdout);
  assert.equal(parsed.statusLine.type, 'command');
  const candidates = [
    [launcherPath(env.AGENTDECK_HOME), 'claude-statusline'],
    [await fs.realpath(launcherPath(env.AGENTDECK_HOME)), 'claude-statusline'],
  ];
  assert.ok(
    candidates.some(expectedArgs => (
      process.platform === 'win32'
        ? matchesWindowsShellArguments(parsed.statusLine.command, expectedArgs)
        : matchesPosixArguments(parsed.statusLine.command, expectedArgs)
    )),
    `Unexpected claude-statusline command: ${parsed.statusLine.command}`,
  );

  assert.equal(await dispatchCompanion(['unknown-command']), false);
  const prevExitCode = process.exitCode;
  t.after(() => { process.exitCode = prevExitCode; });
  await runCompanionCommand(['watch-quota-resets', 'extra-arg']);
  assert.equal(process.exitCode, 2);
});

test('Wave 10 P0-2: processStartedAt short-circuits own PID and startQuotaResetWatcher coalesces & cools down', async t => {
  clearProcessStartedAtCache();
  const execMock = t.mock.method(childProcess, 'execFile', () => {
    assert.fail('processStartedAt(process.pid) must not spawn powershell.exe or ps');
  });
  const selfStart = await processStartedAt(process.pid);
  assert.equal(selfStart, Math.round(performance.timeOrigin));
  assert.equal(execMock.mock.callCount(), 0);

  // Coalescing & active-lock cooldown in startQuotaResetWatcher
  const home = await tempDirectory(t, 'AgentDeck Wave10 coalesce ');
  clearQuotaResetWatcherStartCache();
  t.after(() => clearQuotaResetWatcherStartCache());
  await updateAlertSettings({ desktopEnabled: true, quotaReset: true }, home);
  const lockPath = join(home, 'quota-reset-watcher.lock');

  let lstatLockChecks = 0;
  const realLstat = fs.lstat;
  await withFileLock(lockPath, async () => {
    const lstatMock = t.mock.method(fs, 'lstat', async (target, ...args) => {
      if (target === lockPath) lstatLockChecks++;
      return realLstat(target, ...args);
    });
    t.after(() => lstatMock.mock.restore());

    await Promise.all([
      startQuotaResetWatcher(home),
      startQuotaResetWatcher(home),
      startQuotaResetWatcher(home),
      startQuotaResetWatcher(home),
    ]);
    assert.equal(lstatLockChecks, 1, 'concurrent startQuotaResetWatcher calls must coalesce into one lock check');

    // Follow-up calls within cooldown must perform 0 additional lock checks.
    await startQuotaResetWatcher(home);
    await startQuotaResetWatcher(home);
    assert.equal(lstatLockChecks, 1, 'active watcher cooldown must suppress immediate follow-up lock checks');
  }, { lease: true });
});

test('Wave 10 P0-3: ActivityPanel pauses polling when unfocused and activityChangeStamp avoids opening .seq', async t => {
  const { home, env } = await tempHome(t);
  await publishActivityChange(home);

  const seqFile = eventChangePath(home);
  const realOpen = fs.open;
  t.mock.method(fs, 'open', async (target, ...args) => {
    if (target === seqFile) assert.fail('activityChangeStamp must use fileStamp (lstat) instead of opening .seq');
    return realOpen(target, ...args);
  });
  const firstStamp = await activityChangeStamp(home);
  assert.notEqual(firstStamp, 'missing');
  await publishActivityChange(home);
  const secondStamp = await activityChangeStamp(home);
  assert.notEqual(secondStamp, firstStamp);

  const clock = manualClock();
  let supplementalReads = 0;
  const statuses = [];
  const panel = activityPanel(t, env, () => undefined, undefined, {
    async read() {
      supplementalReads++;
      return [];
    },
  }, clock);
  panel.trackStatus(status => statuses.push(status));
  await eventually(() => clock.scheduled());
  const readsBeforeBlur = supplementalReads;

  panel.setFocused(false);
  assert.equal(clock.scheduled(), false, 'ActivityPanel must stop polling while unfocused when pauseWhenUnfocused is true');

  const event = { provider: 'codex', sessionId: 'blurred-session', occurredAt: new Date(clock.now()).toISOString() };
  await storeEvent({ ...event, kind: 'agent.active', sourceEvent: 'UserPromptSubmit' }, home);
  assert.equal(clock.scheduled(), false, 'storing an event while unfocused must not reschedule polling');
  assert.equal(supplementalReads, readsBeforeBlur, 'unfocused ActivityPanel must not run supplemental reads');
  assert.equal(statuses.at(-1).activeCount, 0);

  panel.setFocused(true);
  await eventually(() => statuses.at(-1).activeCount === 1);
  assert.ok(supplementalReads > readsBeforeBlur, 'refocusing ActivityPanel must immediately refresh');

  // Disabling pauseWhenUnfocused keeps polling while unfocused.
  panel.setPauseWhenUnfocused(false);
  panel.setFocused(false);
  await eventually(() => clock.scheduled());
  await clock.advance(5000);
  assert.equal(clock.scheduled(), true);
});

test('Wave 10 P0-4: EditorFocusReporter avoids watchFile polling when unfocused and detects live settings via fs.watch', async t => {
  const home = join(await tempDirectory(t, 'AgentDeck Wave10 focus '), 'agentdeck');
  withEnvOverrides(t, { AGENTDECK_HOME: home });
  await updateAlertSettings({ suppressWhenEditorFocused: false }, home);

  const watchFileMock = t.mock.method(fsSync, 'watchFile', () => {
    assert.fail('watchFocusSettings must use directory fs.watch rather than fs.watchFile polling when parent directory exists');
  });
  const changes = new EventEmitter();
  const { EditorFocusReporter } = loadExtensionModule(t, 'focus', {
    window: { onDidChangeWindowState: changes.event, state: { focused: false } },
  });
  const reporter = new EditorFocusReporter();
  try {
    assert.equal(await hasFocusedEditor(home), false);
    assert.equal(watchFileMock.mock.callCount(), 0);

    // Focus window, then enable suppression dynamically via alerts.json atomic replacement.
    changes.fire({ focused: true });
    await updateAlertSettings({ suppressWhenEditorFocused: true }, home);
    await eventually(() => hasFocusedEditor(home));
    assert.equal(watchFileMock.mock.callCount(), 0);

    changes.fire({ focused: false });
    await eventually(async () => !(await hasFocusedEditor(home)));
  } finally {
    reporter.dispose();
  }

  // Direct watchFocusSettings cleanup check
  let notified = 0;
  const stop = watchFocusSettings(join(home, 'alerts.json'), () => { notified++; });
  try {
    await updateAlertSettings({ suppressWhenEditorFocused: false }, home);
    await eventually(() => notified > 0);
  } finally {
    stop();
  }
});
