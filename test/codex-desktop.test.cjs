const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdir, mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { CodexDesktopRestart } = require('../dist/runtime/accounts/codex-desktop');
const { ClaudeCredentialFile, CodexCredentialFile } = require('../dist/runtime/accounts/credentials');
const { FileAccountVault } = require('../dist/runtime/accounts/vault');

const cli = join(__dirname, '../dist/runtime/cli.js');
const instance = { pid: 12345, startedAt: '638708248000000000' };
const settings = { enabled: false, weeklyRemainingThreshold: 5, fiveHourRemainingThreshold: null, lockDurationMinutes: 30 };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'AgentDeck desktop restart '));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

test('desktop restart modes check the active profile and never act on stale confirmation', async t => {
  const home = await fixture(t);
  const calls = [];
  const source = {
    async find() { calls.push('find'); return instance; },
    async restart(target) { assert.equal(target, instance); calls.push('restart'); return 'reopen-requested'; },
  };
  const desktop = new CodexDesktopRestart(home, source, () => true);
  const confirm = async running => { assert.equal(running, true); calls.push('confirm'); return true; };

  assert.equal(await desktop.afterSwitch('off', confirm), undefined);
  assert.equal(await desktop.afterSwitch('manual'), undefined);
  assert.deepEqual(calls, []);
  const isolated = new CodexDesktopRestart(home, source, () => false);
  assert.equal(await isolated.afterSwitch('auto'), undefined);
  assert.equal(await isolated.afterSwitch('manual', async running => {
    assert.equal(running, false);
    return true;
  }), undefined);
  assert.deepEqual(calls, []);

  let allowed = true;
  assert.equal(await desktop.afterSwitch('manual', async running => {
    assert.equal(running, true);
    allowed = false;
    return true;
  }, () => allowed), undefined);
  assert.deepEqual(calls.splice(0), ['find']);
  assert.equal(await desktop.afterSwitch('manual', confirm), 'reopen-requested');
  assert.deepEqual(calls.splice(0), ['find', 'confirm', 'restart']);
  assert.equal(await desktop.afterSwitch('auto', confirm), 'reopen-requested');
  assert.deepEqual(calls, ['find', 'restart']);
});

test('simultaneous desktop requests serialize the graceful restart across callers', async t => {
  const home = await fixture(t);
  let begin;
  let finish;
  const begun = new Promise(resolve => { begin = resolve; });
  const finished = new Promise(resolve => { finish = resolve; });
  let restarts = 0;
  const source = {
    async find() { return instance; },
    async restart() {
      restarts++;
      begin();
      await finished;
      return 'still-running';
    },
  };
  const first = new CodexDesktopRestart(home, source, () => true);
  const second = new CodexDesktopRestart(home, source, () => true);
  const pending = first.afterSwitch('auto');
  try {
    await Promise.race([begun, pending]);
    assert.equal(await second.afterSwitch('auto'), undefined);
  } finally {
    finish();
  }
  assert.equal(await pending, 'still-running');
  assert.equal(restarts, 1);
  assert.deepEqual(await readdir(join(home, 'accounts', 'codex')), []);
});

test('Windows CLI restarts after a committed Codex switch or restore and keeps a successful swap if the app stays open', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await fixture(t);
  const home = join(root, 'vault');
  const profile = join(root, '.codex');
  const auth = join(profile, 'auth.json');
  const preload = join(root, 'desktop-fixture.cjs');
  const log = join(root, 'operations.log');
  const env = { ...process.env, AGENTDECK_HOME: home, CODEX_HOME: profile, HOME: root, USERPROFILE: root };
  await mkdir(profile);
  const writeCredential = accessToken => writeFile(auth, JSON.stringify({ tokens: { access_token: accessToken } }));
  const vault = new FileAccountVault(new CodexCredentialFile(() => profile), home);
  const claude = new FileAccountVault(new ClaudeCredentialFile(() => join(root, 'claude')), home);
  await writeCredential('fixture-codex-first');
  const first = await vault.importCurrent('First');
  await writeCredential('fixture-codex-second');
  const second = await vault.importCurrent('Second');
  await assert.rejects(claude.updateAutoSwitchSettings({ ...settings, codexDesktopRestart: 'auto' }), /available for Codex/);
  await assert.rejects(vault.updateAutoSwitchSettings({ ...settings, codexDesktopRestart: 'invalid' }), /valid thresholds/);
  assert.equal(await vault.desktopRestartMode(), 'manual');

  await writeFile(preload, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const cp = require('node:child_process');
    const { promisify } = require('node:util');
    cp.execFile = function () { assert.fail('Unexpected unpromisified command'); };
    cp.execFile[promisify.custom] = async (executable, args) => {
      assert.equal(path.basename(executable).toLowerCase(), 'powershell.exe');
      assert.equal(args.at(-2), '-EncodedCommand');
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      assert.match(script, /OpenAI\\.Codex_2p2nqsd0c76g0/);
      assert.match(script, /SessionId.*MainWindowHandle/);
      assert.match(script, /MainModule\\.FileName/);
      assert.match(script, /GetOwnerSid/);
      const restarting = script.includes('CloseMainWindow()');
      if (restarting) {
        assert.match(script, /12345.*638708248000000000/);
        assert.match(script, /CloseMainWindow\\(\\).*WaitForExit\\(8000\\)/);
        assert.match(script, /shell:AppsFolder\\\\/);
        assert.doesNotMatch(script, /Stop-Process|\\.Kill\\(/);
      }
      const active = JSON.parse(fs.readFileSync(${JSON.stringify(auth)}, 'utf8'));
      assert.equal(active.tokens.access_token, process.env.AGENTDECK_FIXTURE_DESKTOP_ACTIVE);
      fs.appendFileSync(${JSON.stringify(log)}, restarting ? 'restart\\n' : 'find\\n');
      return { stdout: restarting ? process.env.AGENTDECK_FIXTURE_DESKTOP_OUTCOME : ${JSON.stringify(JSON.stringify(instance))},
        stderr: '' };
    };
  `);
  const run = (active, outcome, ...args) => {
    const result = spawnSync(process.execPath, [cli, 'accounts', ...args], {
      env: { ...env, NODE_OPTIONS: `--require "${preload.replaceAll('\\', '/')}"`,
        AGENTDECK_FIXTURE_DESKTOP_ACTIVE: active, AGENTDECK_FIXTURE_DESKTOP_OUTCOME: outcome,
      },
      encoding: 'utf8', timeout: 8000,
    });
    assert.equal(result.status, 0, result.stderr);
    return { result: JSON.parse(result.stdout), stderr: result.stderr };
  };

  const manual = run('fixture-codex-first', 'reopen-requested', 'switch', 'codex', first.accountId);
  assert.equal(manual.result.changed, true);
  assert.match(manual.stderr, /Restart the Codex desktop app/);
  assert.equal(await readFile(log, 'utf8'), 'find\n');

  await vault.updateAutoSwitchSettings({ ...settings, codexDesktopRestart: 'auto' });
  await vault.updateAutoSwitchSettings(settings);
  assert.equal(await vault.desktopRestartMode(), 'auto');
  const restored = run('fixture-codex-second', 'still-running', 'restore', 'codex', manual.result.backupId);
  assert.equal(restored.result.changed, true);
  assert.match(restored.stderr, /desktop app stayed open/);
  assert.doesNotMatch(restored.stderr, /fixture-codex-second/);
  assert.equal((await vault.list()).activeAccountId, second.accountId);
  assert.equal(await readFile(log, 'utf8'), 'find\nfind\nrestart\n');

  await vault.updateAutoSwitchSettings({ ...settings, codexDesktopRestart: 'off' });
  assert.equal(run('fixture-codex-first', 'reopen-requested', 'switch', 'codex', first.accountId).result.changed, true);
  assert.equal(await readFile(log, 'utf8'), 'find\nfind\nrestart\n');
});
