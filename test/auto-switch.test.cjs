const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { AutoSwitchCoordinator } = require('../dist/runtime/accounts/auto-switch');
const { chooseAutoSwitchAccount } = require('../dist/runtime/accounts/auto-switch-policy');
const { CodexCredentialFile } = require('../dist/runtime/accounts/credentials');
const { AccountVaultRegistry } = require('../dist/runtime/accounts/registry');
const { FileAccountVault } = require('../dist/runtime/accounts/vault');
const { hash } = require('../dist/runtime/files');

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
