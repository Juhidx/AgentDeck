const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout } = require('node:timers/promises');
const { AutoSwitchCoordinator, publishAutoSwitchAlert } = require('../dist/runtime/accounts/auto-switch');
const { chooseAutoSwitchAccount } = require('../dist/runtime/accounts/auto-switch-policy');
const { CodexCredentialFile } = require('../dist/runtime/accounts/credentials');
const { AccountVaultRegistry } = require('../dist/runtime/accounts/registry');
const { FileAccountVault } = require('../dist/runtime/accounts/vault');
const { hash } = require('../dist/runtime/files');
const { EditorFocusLease } = require('../dist/runtime/focus');
const { readAlerts, updateAlertSettings } = require('../dist/runtime/alerts/store');

const now = Date.parse('2026-03-01T10:00:00Z');
const settings = { enabled: true, weeklyRemainingThreshold: 5, fiveHourRemainingThreshold: 10, lockDurationMinutes: 30 };

function card(accountId, isActive, weeklyLeft, fiveHourLeft, options = {}) {
  const reset = new Date(now + 3_600_000).toISOString();
  return {
    provider: 'codex', accountId, isActive, profileHash: 'fixture', status: 'available', source: 'oauth-api',
    observedAt: new Date(now - 60_000).toISOString(),
    windows: [
      { kind: 'secondary', durationMinutes: 10080, resetsAt: reset, usedPercent: 100 - weeklyLeft },
      { kind: 'primary', durationMinutes: 300, resetsAt: reset, usedPercent: 100 - fiveHourLeft },
    ],
    ...options,
  };
}

test('auto-switch ranks healthy alternates by weekly quota and uses 5-hour quota for ties', () => {
  const active = card('acct_active', true, 92, 3);
  const betterWeekly = card('acct_weekly', false, 52, 16);
  const betterShort = card('acct_short', false, 40, 95);
  const betterTie = card('acct_tie', false, 52, 30);
  const stillLow = card('acct_low', false, 99, 4);
  assert.equal(chooseAutoSwitchAccount([active, betterWeekly, betterShort, stillLow], active.accountId, settings, now), betterWeekly.accountId);
  assert.equal(chooseAutoSwitchAccount([active, betterWeekly, betterTie], active.accountId, settings, now), betterTie.accountId);
  assert.equal(chooseAutoSwitchAccount([active, stillLow], active.accountId, settings, now), undefined);
  const atThreshold = card('acct_active', true, 5, 10);
  assert.equal(chooseAutoSwitchAccount([atThreshold, betterTie], active.accountId, settings, now), undefined);
});

test('auto-switch disregards stale, cached, expired, missing, and unknown observations', () => {
  const active = card('acct_active', true, 2, 2);
  const usable = card('acct_usable', false, 40, 20);
  for (const invalid of [
    { source: 'cached-inactive' },
    { observedAt: new Date(now - 301_000).toISOString() },
    { observedAt: new Date(now + 1_000).toISOString() },
    { status: 'auth-required' },
    { windows: [] },
    { windows: usable.windows.map(window => ({ ...window, resetsAt: new Date(now).toISOString() })) },
  ]) {
    assert.equal(chooseAutoSwitchAccount([active, { ...usable, ...invalid }], active.accountId, settings, now), undefined);
    assert.equal(chooseAutoSwitchAccount([{ ...active, ...invalid }, usable], active.accountId, settings, now), undefined);
  }
  const weeklyOnly = { ...active, windows: [active.windows[0]] };
  assert.equal(chooseAutoSwitchAccount([weeklyOnly, usable], active.accountId, settings, now), usable.accountId);
  assert.equal(chooseAutoSwitchAccount([active, { ...usable, windows: [usable.windows[1]] }], active.accountId, settings, now), undefined);
});

async function vaultFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'AgentDeck auto-switch '));
  t.after(() => rm(root, { force: true, recursive: true }));
  const home = join(root, 'vault');
  const profile = join(root, 'codex');
  await mkdir(profile);
  const auth = join(profile, 'auth.json');
  const credential = token => JSON.stringify({ tokens: { access_token: token } });
  const alternate = credential('fixture-auto-switch-alternate');
  const starting = credential('fixture-auto-switch-starting');
  let timestamp = now;
  const vault = new FileAccountVault(new CodexCredentialFile(() => profile), home, () => {}, () => timestamp);
  await writeFile(auth, alternate);
  const target = await vault.importCurrent('Alternate');
  await writeFile(auth, starting);
  const active = await vault.importCurrent('Starting');
  const cards = [
    card(active.accountId, true, 1, 2, { profileHash: hash(profile) }),
    card(target.accountId, false, 75, 50, { profileHash: hash(profile) }),
  ];
  return { home, profile, auth, vault, alternate, starting, target, active, cards, advance: ms => { timestamp += ms; } };
}

test('the vault rechecks live identity, profile, and persisted locks before one atomic switch', async t => {
  const { home, auth, vault, alternate, starting, target, active, cards, advance } = await vaultFixture(t);
  const registry = new AccountVaultRegistry([vault]);
  let allowed = true;
  const failures = [];
  const coordinator = new AutoSwitchCoordinator(registry, () => allowed, provider => failures.push(provider));
  assert.deepEqual(await coordinator.evaluate(cards), []);
  await assert.rejects(vault.updateAutoSwitchSettings({ ...settings, weeklyRemainingThreshold: 101 }), /valid thresholds/);
  await vault.updateAutoSwitchSettings(settings);
  assert.equal((await vault.list()).policy.codexDesktopRestart, 'manual');
  await vault.setAutoSwitchLock(true);
  assert.equal((await vault.list()).lockUntil, new Date(now + 30 * 60_000).toISOString());
  assert.deepEqual(await coordinator.evaluate(cards), []);
  await vault.setAutoSwitchLock(false);
  assert.equal((await vault.list()).lockUntil, undefined);
  assert.deepEqual(await coordinator.evaluate(cards.map(card => ({ ...card, profileHash: 'other-profile' }))), []);
  await writeFile(auth, alternate);
  assert.deepEqual(await coordinator.evaluate(cards), []);
  await writeFile(auth, starting);
  allowed = false;
  assert.deepEqual(await coordinator.evaluate(cards), []);
  allowed = true;

  const results = (await Promise.all([coordinator.evaluate(cards), coordinator.evaluate(cards)])).flat();
  assert.deepEqual(results.map(result => result.account.accountId), [target.accountId]);
  assert.deepEqual(results[0].event, {
    kind: 'account.switched', provider: 'codex', reason: 'auto', switchId: results[0].event.switchId,
    fromAccountLabel: active.label, toAccountLabel: target.label, occurredAt: new Date(now).toISOString(),
  });
  assert.match(results[0].event.switchId, /^[a-f\d]{64}$/);
  assert.deepEqual(failures, []);
  assert.equal(await readFile(auth, 'utf8'), alternate);
  const [backup] = await vault.listBackups();
  assert.equal((await vault.listBackups()).length, 1);
  assert.equal(await readFile(join(home, 'accounts', 'codex', 'backups', backup.backupId + '.json'), 'utf8'), starting);
  assert.equal((await vault.list()).lockUntil, new Date(now + 30 * 60_000).toISOString());
  assert.doesNotMatch(JSON.stringify(results) + JSON.stringify(await vault.list()), /fixture-auto-switch/);

  advance(60_000);
  await vault.switchTo(active.accountId);
  assert.equal((await vault.list()).lockUntil, new Date(now + 31 * 60_000).toISOString());
  assert.deepEqual(await coordinator.evaluate(cards), []);
  assert.equal(await readFile(auth, 'utf8'), starting);

  advance(30 * 60_000);
  const atExpiry = new Date(now + 31 * 60_000).toISOString();
  const fresh = cards.map(card => ({ ...card, observedAt: atExpiry }));
  assert.deepEqual((await coordinator.evaluate(fresh)).map(result => result.account.accountId), [target.accountId]);
  assert.equal(await readFile(auth, 'utf8'), alternate);
});

test('recovering an interrupted credential replacement commits its recorded lock deadline', async t => {
  const { home, auth, vault, alternate, starting, target } = await vaultFixture(t);
  const lockUntil = new Date(now + 30 * 60_000).toISOString();
  const path = process.platform === 'win32' ? auth.toLowerCase() : auth;
  const pending = {
    schemaVersion: 1, accountId: target.accountId, profileHash: hash(path),
    before: hash(starting), after: hash(alternate), lockUntil,
  };
  await writeFile(join(home, 'accounts', 'codex', 'switch.pending.json'), JSON.stringify(pending), { mode: 0o600 });
  await writeFile(auth, alternate);
  assert.equal((await vault.switchTo(target.accountId)).changed, false);
  assert.equal((await vault.list()).lockUntil, lockUntil);
});

test('auto-switch checks its permission again when publishing the replacement', async t => {
  const { auth, vault, starting, cards } = await vaultFixture(t);
  await vault.updateAutoSwitchSettings(settings);
  let checks = 0;
  await assert.rejects(vault.switchForQuota(cards, () => ++checks < 4), /conditions changed/);
  assert.equal(checks, 4);
  assert.equal(await readFile(auth, 'utf8'), starting);
  assert.equal((await vault.list()).lockUntil, undefined);
});

function switchEvent(name) {
  return {
    kind: 'account.switched', provider: 'codex', reason: 'auto',
    switchId: hash(name), fromAccountLabel: 'Personal [email]', toAccountLabel: 'Work <Team>',
    occurredAt: new Date(now).toISOString(),
  };
}

test('auto-switch alerts migrate old settings and record suppressed changes once', async t => {
  const { home } = await vaultFixture(t);
  await writeFile(join(home, 'alerts.json'), JSON.stringify({ settings: { desktopEnabled: false }, history: [] }));
  assert.equal((await readAlerts(home)).settings.autoSwitch, true);
  const disabled = switchEvent('desktop off');
  await Promise.all([publishAutoSwitchAlert(disabled, home), publishAutoSwitchAlert(disabled, home)]);
  assert.deepEqual((await readAlerts(home)).history.map(row => row.delivery), ['disabled']);

  await updateAlertSettings({ desktopEnabled: true, autoSwitch: false }, home);
  const filtered = switchEvent('category off');
  await publishAutoSwitchAlert(filtered, home);
  await updateAlertSettings({ autoSwitch: true, muted: true }, home);
  const muted = switchEvent('muted');
  await publishAutoSwitchAlert(muted, home);
  const lease = new EditorFocusLease(home);
  await lease.renew();
  await updateAlertSettings({ muted: false, suppressWhenEditorFocused: true }, home);
  const focused = switchEvent('focused');
  await publishAutoSwitchAlert(focused, home);
  await lease.clear();

  const { history } = await readAlerts(home);
  assert.deepEqual(history.map(row => row.delivery), ['focused', 'muted', 'filtered', 'disabled']);
  assert.deepEqual(history.map(row => row.event), [focused, muted, filtered, disabled]);
  assert.ok(history.every(row => row.category === 'autoSwitch' && row.id === row.event.switchId));
});

test('the installed runtime delivers a repeated automatic switch alert exactly once', async t => {
  const { home, profile } = await vaultFixture(t);
  const cli = require.resolve('../dist/runtime/cli');
  const env = { ...process.env, AGENTDECK_HOME: home, CODEX_HOME: profile, NODE_OPTIONS: '' };
  const run = (args, environment = env) => execFileSync(process.execPath, args, { env: environment, encoding: 'utf8', timeout: 8000 });
  run([cli, 'runtime', 'install']);
  const settings = JSON.parse(run([cli, 'alerts', 'settings', 'desktopEnabled=true', 'autoSwitch=true']));
  assert.equal(settings.autoSwitch, true);

  const preload = join(home, 'auto-switch-desktop.cjs');
  const calls = join(home, 'auto-switch-desktop.jsonl');
  await writeFile(preload, `
    const { appendFileSync } = require('node:fs');
    require('node:child_process').execFile = (executable, args, options, callback) => {
      appendFileSync(process.env.AGENTDECK_TEST_SWITCH_DESKTOP, JSON.stringify({ executable, args }) + '\\n');
      setTimeout(() => callback(null, '', ''), 150);
    };
  `);
  const testEnv = {
    ...env, NODE_OPTIONS: `--require "${preload.replaceAll('\\', '/')}"`, AGENTDECK_TEST_SWITCH_DESKTOP: calls,
  };
  const event = switchEvent('desktop delivery');
  const publisher = require.resolve('../dist/runtime/accounts/auto-switch');
  run(['-e', `
    const { publishAutoSwitchAlert } = require(process.argv[1]);
    const event = JSON.parse(process.argv[2]);
    Promise.all([publishAutoSwitchAlert(event), publishAutoSwitchAlert(event)])
      .catch(error => { console.error(error); process.exitCode = 1; });
  `, publisher, JSON.stringify(event)], testEnv);

  const deadline = Date.now() + 5000;
  while ((await readAlerts(home)).history[0]?.delivery !== 'sent' && Date.now() < deadline) await setTimeout(50);
  assert.deepEqual((await readAlerts(home)).history, [{ id: event.switchId, event, category: 'autoSwitch', delivery: 'sent' }]);
  const commands = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(commands.length, 1);
  const { args } = commands[0];
  if (process.platform === 'win32') {
    const powershell = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    const xml = Buffer.from(/FromBase64String\('([^']+)'\)/.exec(powershell)[1], 'base64').toString('utf8');
    assert.match(xml, /Automatically switched from “Personal \[email\]” to “Work &lt;Team&gt;”/);
  } else {
    assert.match(args.join(' '), /Automatically switched from “Personal \[email\]” to “Work <Team>”/);
  }
});
