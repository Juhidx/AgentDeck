const assert = require('node:assert/strict');
const { fixtureEnvironment, tempDirectory } = require('./helpers/fixture.cjs');
const { execFile, spawnSync } = require('node:child_process');
const { lstat, mkdir, readdir, readFile, rename, rm, symlink, utimes, writeFile } = require('node:fs/promises');

const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { FileAccountVault } = require('../dist/runtime/accounts/vault');
const { AccountActionRegistry } = require('../dist/runtime/accounts/actions');
const { AccountVaultRegistry } = require('../dist/runtime/accounts/registry');
const { runAccounts } = require('../dist/runtime/commands/accounts');
const { AccountIndexStore, accountLabel } = require('../dist/runtime/accounts/index-store');
const { accountDiagnostics } = require('../dist/runtime/accounts/diagnostics');
const { CodexAccountSignIn } = require('../dist/runtime/accounts/codex-sign-in');
const { importLegacyCodexAccounts } = require('../dist/runtime/accounts/legacy-codex');
const { ClaudeCredentialFile, CodexCredentialFile } = require('../dist/runtime/accounts/credentials');
const { isInsideWindowsProfile } = require('../dist/runtime/accounts/private-files');
const paths = require('../dist/runtime/paths');
const files = require('../dist/runtime/files');

const cli = join(__dirname, '../dist/runtime/cli.js');
const runAsync = promisify(execFile);
const workspace = 'fixture-workspace-id';
const providerUser = 'fixture-provider-user';
const fakeCodexToken = 'fixture-codex-access-token';
const fakeClaudeToken = 'fixture-claude-access-token';
const fakeClaudeRefresh = 'fixture-claude-refresh-token';

test('account CLI dispatches registered actions and skips providers without a post-switch action', async t => {
  const printed = t.mock.method(require('../dist/runtime/commands/output'), 'print', () => undefined);
  const calls = [];
  const vaults = new AccountVaultRegistry(['claude', 'antigravity'].map(provider => ({
    provider,
    async switchTo(id) { return { changed: id === 'changed' }; },
    async listBackups() { assert.fail('Unexpected backup list'); },
    async backupCurrent() { assert.fail('Unexpected backup'); },
    async restoreBackup() { return { changed: true }; },
    async desktopRestartMode() { assert.fail('A vault capability cannot opt into a post-switch action'); },
  })));
  const actions = new AccountActionRegistry([{
    provider: 'claude',
    async importLegacy(path) {
      calls.push(path);
      return { accounts: [], skippedDuplicates: 0, skippedInvalid: 0 };
    },
    async afterSwitch() { calls.push('post-switch'); },
  }, {
    provider: 'antigravity',
    async signIn(label, signal) {
      assert.equal(label, 'Fixture account');
      assert.ok(signal instanceof AbortSignal);
      assert.equal(signal.aborted, false);
      calls.push('sign-in');
      return { status: 'already-saved' };
    },
  }]);

  assert.equal(await runAccounts(['import-legacy', 'claude', 'fixture.json'], vaults, actions), undefined);
  assert.equal(await runAccounts(['import-legacy', 'antigravity', 'fixture.json'], vaults, actions), false);
  assert.equal(await runAccounts(['sign-in', 'claude'], vaults, actions), false);
  assert.equal(await runAccounts(['sign-in', 'antigravity', '--label', 'Fixture account'], vaults, actions), undefined);
  assert.deepEqual(printed.mock.calls.at(-1).arguments, [{ status: 'already-saved' }]);
  await runAccounts(['switch', 'claude', 'same'], vaults, actions);
  await runAccounts(['switch', 'claude', 'changed'], vaults, actions);
  await runAccounts(['restore', 'claude', 'backup'], vaults, actions);
  await runAccounts(['switch', 'antigravity', 'changed'], vaults, actions);
  await runAccounts(['switch', 'antigravity', 'changed'], vaults);
  assert.deepEqual(calls, ['fixture.json', 'sign-in', 'post-switch', 'post-switch']);
  assert.equal(printed.mock.callCount(), 7);
});

async function fixture(t) {
  const root = await tempDirectory(t, 'AgentDeck account vault ');
  const home = join(root, 'vault');
  const codex = join(root, 'codex');
  const claude = join(root, 'claude');
  await Promise.all([mkdir(codex), mkdir(claude)]);
  const env = fixtureEnvironment(root, {
    AGENTDECK_HOME: home, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude, ANTIGRAVITY_HOME: join(root, 'antigravity'),
  });
  const codexAuth = join(codex, 'auth.json');
  const claudeAuth = join(claude, '.credentials.json');
  const accountDir = provider => join(home, 'accounts', provider);
  const run = (...args) => spawnSync(process.execPath, [cli, 'accounts', ...args], { env, encoding: 'utf8', timeout: 8000 });
  return { root, home, codex, claude, codexAuth, claudeAuth, env, run, accountDir };
}

function codexCredentials(access = fakeCodexToken, user = providerUser, plan = 'plus') {
  const idToken = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': {
    chatgpt_user_id: user, chatgpt_plan_type: plan,
  } })).toString('base64url');
  return JSON.stringify({ auth_mode: 'chatgpt', tokens: {
    access_token: access, account_id: workspace, id_token: `fixture.${idToken}.signature`,
  } }, null, 2) + '\n';
}

function fromCli(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('Codex saved accounts show the active sign-in plan after an upgrade', async t => {
  const { home, codex, codexAuth, run } = await fixture(t);
  const vault = new FileAccountVault(new CodexCredentialFile(() => codex), home);
  await writeFile(codexAuth, codexCredentials());
  const original = await vault.importCurrent('Personal');
  assert.equal(original.planTier, 'Plus');

  await writeFile(codexAuth, codexCredentials(fakeCodexToken, providerUser, 'prolite'));
  const { accounts } = fromCli(run('list', 'codex'));
  assert.deepEqual(accounts.map(({ accountId, isActive, planTier }) => ({ accountId, isActive, planTier })),
    [{ accountId: original.accountId, isActive: true, planTier: 'Pro' }]);
  const index = new AccountIndexStore(home, 'codex');
  assert.equal((await index.list()).accounts[0].planTier, 'Plus');

  await writeFile(codexAuth, codexCredentials(fakeCodexToken, providerUser, 'promax'));
  await vault.importCurrent();
  assert.equal((await index.list()).accounts[0].planTier, 'Pro (Max)');
});

test('imported labels reject credentials from the saved sign-in and known token formats', async t => {
  const { home, codex } = await fixture(t);
  const vault = new FileAccountVault(new CodexCredentialFile(() => codex), home);
  await assert.rejects(vault.importSavedCredentials([{
    content: Buffer.from(codexCredentials()), label: `Work ${workspace}`,
  }]), /separate from the credential file/);
  assert.deepEqual((await vault.list()).accounts, []);
  for (const secret of ['github_pat_' + 'a'.repeat(22), 'AIza' + 'a'.repeat(35), 'AKIA' + 'A'.repeat(16),
    'Bearer private-fixture-token', 'xoxb-' + 'a'.repeat(16), '-----BEGIN PRIVATE KEY-----']) {
    assert.throws(() => accountLabel(`Work ${secret}`), /without credentials/);
  }
  assert.equal(accountLabel('Bearer authentication'), 'Bearer authentication');
});

test('account diagnostics report storage and legacy conflicts without exposing credential or path data', async t => {
  const { root, home, codex, codexAuth, claudeAuth, run } = await fixture(t);
  const config = join(codex, 'config.toml');
  await writeFile(codexAuth, codexCredentials('fixture-private-bearer'));
  await writeFile(claudeAuth, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-private-claude' } }));
  await writeFile(config, 'cli_auth_credentials_store = "keyring"\n');
  const result = run('diagnostics');
  const report = fromCli(result);
  assert.deepEqual(report.codex, { credentialStore: 'unsupported-or-unreadable', accountsManager: 'unchecked' });
  assert.equal(report.antigravity.credentialStore, 'hub-managed');
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-private|AgentDeck account vault|provider-user/);
  await assert.rejects(lstat(home), { code: 'ENOENT' });
  await writeFile(config, 'cli_auth_credentials_store = "file"\n');
  assert.equal(fromCli(run('diagnostics')).codex.credentialStore, 'file');

  const mac = await accountDiagnostics({
    home, userHome: root, platform: 'darwin', claudeProfile: join(root, '.claude'),
    codexStore: new CodexCredentialFile(() => codex), codexAccountsManager: 'enabled',
  });
  assert.equal(mac.vaultLocation, 'not-applicable');
  assert.equal(mac.claude.credentialStore, 'keychain-unsupported');
  assert.equal(mac.codex.accountsManager, 'enabled');
  if (process.platform === 'win32') {
    const profile = join(root, 'profile');
    const outside = join(root, 'elsewhere');
    await Promise.all([mkdir(profile), mkdir(outside)]);
    const link = join(profile, 'redirected');
    await symlink(outside, link, 'junction');
    const win = overrides => accountDiagnostics({ platform: 'win32', windowsProfile: profile,
      codexStore: new CodexCredentialFile(() => codex), ...overrides });
    assert.equal((await win({ home: join(link, 'new-vault') })).vaultLocation, 'outside-profile');
    const inside = join(profile, 'new-vault');
    assert.equal((await win({ home: inside })).vaultLocation, 'inside-profile');
    await assert.rejects(lstat(inside), { code: 'ENOENT' });
  }
});

test('Codex browser sign-in saves through the CLI without replacing the active login or exposing child output', async t => {
  const { root, accountDir, codexAuth, env, run } = await fixture(t);
  const current = codexCredentials('fixture-active-token', 'current-user');
  await writeFile(codexAuth, current);
  const active = fromCli(run('import', 'codex'));
  const directory = accountDir('codex');
  const abandoned = join(directory, '.codex-login-ABC123');
  const recent = join(directory, '.codex-login-DEF456');
  const unrelated = join(directory, '.codex-login-not-a-profile');
  await Promise.all([abandoned, recent, unrelated].map(path => mkdir(path, { mode: 0o700 })));
  await writeFile(join(abandoned, 'auth.json'), codexCredentials('fixture-abandoned-token'), { mode: 0o600 });
  const stale = new Date(Date.now() - 48 * 60 * 60 * 1000);
  await Promise.all([abandoned, unrelated].map(path => utimes(path, stale, stale)));
  const bin = join(root, 'fixture-bin');
  await mkdir(bin);
  const binary = join(bin, process.platform === 'win32' ? 'codex.exe' : 'codex');
  const launcher = join(root, 'stub-codex-launch.cjs');
  const browser = join(root, 'stub-browser-sign-in.cjs');
  const content = codexCredentials('fixture-browser-access-token', 'browser-user');
  await writeFile(binary, '', { mode: 0o700 });
  await writeFile(launcher, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const cp = require('node:child_process');
    const spawn = cp.spawn;
    cp.spawn = (executable, args, options) => {
      const actual = fs.realpathSync.native(executable);
      const expected = fs.realpathSync.native(process.env.AGENTDECK_FIXTURE_CODEX_BINARY);
      assert.equal(process.platform === 'win32' ? actual.toLowerCase() : actual,
        process.platform === 'win32' ? expected.toLowerCase() : expected);
      assert.deepEqual(args, ['login']);
      assert.equal(options.stdio, 'ignore');
      return spawn(process.execPath, [${JSON.stringify(browser)}], options);
    };
  `);
  await writeFile(browser, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    assert.equal(fs.realpathSync.native(process.cwd()), fs.realpathSync.native(process.env.CODEX_HOME));
    assert.match(process.cwd(), /[\\\\/]\\.codex-login-[a-z\\d]+$/i);
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    assert.equal(process.env.CODEX_ACCESS_TOKEN, undefined);
    assert.equal(process.env.NODE_OPTIONS, undefined);
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.match(fs.readFileSync('config.toml', 'utf8'), /cli_auth_credentials_store = "file"/);
    assert.equal(fs.existsSync('auth.json'), false);
    process.stderr.write('fixture-provider-diagnostic-token');
    fs.writeFileSync('auth.json', ${JSON.stringify(content)}, { mode: 0o600 });
    process.exitCode = Number(process.env.AGENTDECK_FIXTURE_LOGIN_FAILURE || 0);
  `);
  const signIn = (fail = false, executable = binary) => spawnSync(process.execPath, [cli, 'accounts', 'sign-in', 'codex', '--label', 'Browser account'], {
    env: fixtureEnvironment(root, { AGENTDECK_HOME: env.AGENTDECK_HOME, CODEX_HOME: env.CODEX_HOME,
      CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR, PATH: bin,
      NODE_OPTIONS: `--require "${launcher.replaceAll('\\', '/')}"`, ELECTRON_RUN_AS_NODE: '1',
      OPENAI_API_KEY: 'fixture-inherited-api-key', CODEX_ACCESS_TOKEN: 'fixture-inherited-token',
      AGENTDECK_FIXTURE_CODEX_BINARY: executable,
      ...(fail && { AGENTDECK_FIXTURE_LOGIN_FAILURE: '1' }),
    }),
    encoding: 'utf8', timeout: 8000,
  });
  const failed = signIn(true);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /sign-in did not finish/);
  assert.doesNotMatch(failed.stderr, /fixture-provider-diagnostic-token/);
  assert.deepEqual(fromCli(run('list', 'codex')).accounts.map(account => account.accountId), [active.accountId]);

  const added = signIn();
  const result = fromCli(added);
  assert.equal(result.status, 'saved');
  assert.equal(result.account.label, 'Browser account');
  assert.equal(result.account.isActive, false);
  let duplicate;
  if (process.platform === 'win32' && ['x64', 'arm64'].includes(process.arch)) {
    const npm = join(bin, 'node_modules', '@openai');
    const packageRoot = join(npm, `codex-win32-${process.arch}`);
    const target = `${process.arch === 'x64' ? 'x86_64' : 'aarch64'}-pc-windows-msvc`;
    const native = join(packageRoot, 'vendor', target, 'bin', 'codex.exe');
    await mkdir(dirname(native), { recursive: true });
    await writeFile(join(packageRoot, 'package.json'), '{}');
    await mkdir(join(npm, 'codex', 'bin'), { recursive: true });
    await writeFile(join(npm, 'codex', 'bin', 'codex.js'), '');
    await rename(binary, native);
    duplicate = signIn(false, native);
  } else {
    duplicate = signIn();
  }
  assert.deepEqual(fromCli(duplicate), { status: 'already-saved' });
  assert.equal(await readFile(join(directory, 'secrets', result.account.accountId + '.json'), 'utf8'), content);
  assert.equal(await readFile(codexAuth, 'utf8'), current);
  assert.equal(fromCli(run('list', 'codex')).activeAccountId, active.accountId);
  const index = await readFile(join(directory, 'index.json'), 'utf8');
  assert.doesNotMatch(added.stdout + added.stderr + index, /fixture-.*token|browser-user/);
  assert.deepEqual((await readdir(directory)).filter(name => name.includes('login')).sort(),
    ['.codex-login-DEF456', '.codex-login-not-a-profile']);
});

test('cancelling Codex browser onboarding discards credentials and releases the cross-process login lock', async t => {
  const { home, codex, accountDir } = await fixture(t);
  const { installRuntime, syncInstalledRuntime } = require('../dist/runtime/install');
  const vault = new FileAccountVault(new CodexCredentialFile(() => codex), home);
  const cancellation = new AbortController();
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const service = new CodexAccountSignIn(vault, home, {
    async run(profile, signal) {
      await writeFile(join(profile, 'auth.json'), codexCredentials(), { mode: 0o600 });
      return new Promise(resolve => {
        signal.addEventListener('abort', () => resolve(false), { once: true });
        markStarted();
      });
    },
  });
  t.after(() => cancellation.abort());
  const pending = service.add(undefined, cancellation.signal);
  await Promise.race([started, pending]);
  const abandoned = join(accountDir('codex'), '.codex-login-HJK789');
  const stale = new Date(Date.now() - 48 * 60 * 60 * 1000);
  try {
    await mkdir(abandoned, { mode: 0o700 });
    await writeFile(join(abandoned, 'auth.json'), codexCredentials('fixture-orphan-token'), { mode: 0o600 });
    await utimes(abandoned, stale, stale);
    await assert.rejects(service.add(), /Another AgentDeck window or command is signing in/);
    await installRuntime(process.execPath, home);
    assert.ok((await lstat(abandoned)).isDirectory());
  } finally {
    cancellation.abort();
  }
  assert.equal(await pending, undefined);
  assert.deepEqual((await vault.list()).accounts, []);
  const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 5000 });
  assert.equal(exited.status, 0);
  await writeFile(join(accountDir('codex'), 'login.lock'), String(exited.pid));
  await syncInstalledRuntime(home);
  assert.deepEqual(await readdir(accountDir('codex')), []);
});

test('legacy Codex import keeps the active sign-in and skips existing and invalid export entries', async t => {
  const { root, codexAuth, run, accountDir } = await fixture(t);
  const existing = codexCredentials('fixture-existing-live-token', 'existing-user');
  await writeFile(codexAuth, existing);
  const saved = fromCli(run('import', 'codex', '--label', 'Existing label'));

  const current = codexCredentials('fixture-current-live-token', 'current-user');
  await writeFile(codexAuth, current);
  const newAccount = JSON.parse(codexCredentials('fixture-new-access-token', 'new-user'));
  newAccount.tokens.refresh_token = 'fixture-new-refresh-token';
  const source = join(root, 'shared codex accounts.json');
  const entries = [
    { ...JSON.parse(codexCredentials('fixture-existing-stale-token', 'existing-user')), account_name: 'Old name' },
    { ...JSON.parse(codexCredentials('fixture-current-stale-token', 'current-user')), account_name: 'Current' },
    { tokens: { ...newAccount.tokens, account_id: null }, account_id: workspace, account_name: 'Work reader@example.test',
      email: 'raw@example.test', quota: { raw_data: 'ignored-private-export' } },
    { ...newAccount, account_name: 'Duplicate of Work' },
    { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-fixture-not-a-subscription' },
    { tokens: { access_token: 'fixture-missing-id-token' } },
  ];
  const original = '\uFEFF' + JSON.stringify(entries);
  await writeFile(source, original);
  const imported = run('import-legacy', 'codex', source);
  const result = fromCli(imported);
  assert.deepEqual(result.accounts.map(account => [account.label, account.isActive, account.planTier]), [
    ['Current', true, 'Plus'], ['Work [email]', false, 'Plus'],
  ]);
  assert.equal(result.skippedDuplicates, 2);
  assert.equal(result.skippedInvalid, 2);
  assert.equal(await readFile(source, 'utf8'), original);
  assert.equal(await readFile(codexAuth, 'utf8'), current);
  const directory = accountDir('codex');
  const secret = accountId => join(directory, 'secrets', accountId + '.json');
  assert.equal(await readFile(secret(saved.accountId), 'utf8'), existing);
  assert.equal(await readFile(secret(result.accounts[0].accountId), 'utf8'), current);
  assert.doesNotMatch(imported.stdout + imported.stderr + await readFile(join(directory, 'index.json'), 'utf8'),
    /raw@example|reader@example|ignored-private-export|fixture-.*token|provider-workspace|(?:existing|current|new)-user/);
  assert.deepEqual(fromCli(run('import-legacy', 'codex', source)), { accounts: [], skippedDuplicates: 4, skippedInvalid: 2 });
  assert.deepEqual(fromCli(run('list', 'codex')).accounts.map(account => account.label), ['Existing label', 'Current', 'Work [email]']);

  const switched = fromCli(run('switch', 'codex', result.accounts[1].accountId));
  assert.equal(switched.changed, true);
  assert.equal(await readFile(join(directory, 'backups', switched.backupId + '.json'), 'utf8'), current);
  assert.deepEqual(JSON.parse(await readFile(codexAuth, 'utf8')), {
    auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: newAccount.tokens, last_refresh: '1970-01-01T00:00:00.000Z',
  });
});

test('legacy Codex import accepts a sign-in backup and rejects metadata-only or unusable files without modifying the vault', async t => {
  const { root, home, codexAuth, run, accountDir } = await fixture(t);
  const backup = join(root, 'accounts-index.backup-1.json');
  await writeFile(backup, JSON.stringify({
    currentAccountId: 'legacy-id', accounts: [{ id: 'legacy-id', email: 'private@example.test', createdAt: 1, updatedAt: 1 }],
  }));
  const rejected = run('import-legacy', 'codex', backup);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /metadata only.*export the accounts as Shared JSON/);
  assert.doesNotMatch(rejected.stderr, /private@example|legacy-id/);
  await assert.rejects(lstat(home), { code: 'ENOENT' });
  await writeFile(backup, '{"tokens":{"access_token":"fixture-incomplete"');
  assert.match(run('import-legacy', 'codex', backup).stderr, /malformed JSON/);
  await writeFile(backup, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-fixture-api-key' }));
  const apiKey = run('import-legacy', 'codex', backup);
  assert.equal(apiKey.status, 1);
  assert.match(apiKey.stderr, /no usable ChatGPT account credentials/);
  assert.doesNotMatch(apiKey.stderr, /sk-fixture-api-key/);
  await assert.rejects(lstat(home), { code: 'ENOENT' });

  const auth = JSON.parse(codexCredentials('fixture-local-backup-token'));
  auth.last_refresh = '2026-01-02T03:04:05.123Z';
  const savedBackup = { ...auth, account_name: 'Alias ' + auth.tokens.access_token,
    tokens: { ...auth.tokens, oauth_provenance: { issuer: 'https://not-a-provider.example.test', client_id: 'external' } } };
  await writeFile(backup, JSON.stringify(savedBackup));
  const imported = fromCli(run('import-legacy', 'codex', backup));
  assert.equal(imported.accounts[0].isActive, false);
  assert.equal(imported.accounts[0].label, 'Codex account 1');
  assert.equal(imported.skippedInvalid, 0);
  await assert.rejects(lstat(codexAuth), { code: 'ENOENT' });
  const secret = join(accountDir('codex'), 'secrets', imported.accounts[0].accountId + '.json');
  assert.deepEqual(JSON.parse(await readFile(secret, 'utf8')), {
    auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { ...auth.tokens, refresh_token: '' }, last_refresh: auth.last_refresh,
  });
});

test('legacy import rolls back new credentials if the vault index cannot be published', async t => {
  const { root, home, codex, codexAuth, accountDir } = await fixture(t);
  const vault = new FileAccountVault(new CodexCredentialFile(() => codex), home);
  const current = codexCredentials();
  await writeFile(codexAuth, current);
  const saved = await vault.importCurrent('Existing');
  const directory = accountDir('codex');
  const index = join(directory, 'index.json');
  const original = await readFile(index, 'utf8');
  const backup = join(root, 'rollback-export.json');
  await writeFile(backup, JSON.stringify(['one', 'two'].map(user => JSON.parse(codexCredentials('fixture-new-token-' + user, user)))));
  const writeAtomically = files.writeAtomically;
  const injected = t.mock.method(files, 'writeAtomically', async (path, data, options) => {
    if (path === index) throw Error('Simulated index publish failure');
    return writeAtomically(path, data, options);
  });
  await assert.rejects(importLegacyCodexAccounts(backup, vault), /Simulated index publish failure/);
  assert.equal(await readFile(index, 'utf8'), original);
  assert.equal(await readFile(codexAuth, 'utf8'), current);
  assert.deepEqual(await readdir(join(directory, 'secrets')), [saved.accountId + '.json']);
  injected.mock.restore();
  assert.equal((await importLegacyCodexAccounts(backup, vault)).accounts.length, 2);
});

test('CLI imports Codex credentials with isolated secrets and separates users in the same workspace', async t => {
  const { home, codexAuth, run, accountDir } = await fixture(t);
  assert.deepEqual(fromCli(run('list', 'codex')).accounts, []);
  await assert.rejects(lstat(home), { code: 'ENOENT' });
  const firstBytes = codexCredentials();
  await writeFile(codexAuth, firstBytes);
  const imported = run('import', 'codex', '--label', 'Work reader@example.test');
  const first = fromCli(imported);
  assert.equal(first.label, 'Work [email]');
  assert.equal(first.planTier, 'Plus');
  assert.equal(first.isActive, true);
  assert.equal(first.storageMode, 'vault-file');
  const directory = accountDir('codex');
  const secret = join(directory, 'secrets', first.accountId + '.json');
  assert.equal(await readFile(secret, 'utf8'), firstBytes);
  assert.equal(await readFile(codexAuth, 'utf8'), firstBytes);
  const rotated = codexCredentials('fixture-rotated-token');
  await writeFile(codexAuth, rotated);
  assert.deepEqual(fromCli(run('import', 'codex')), first);
  assert.equal(await readFile(secret, 'utf8'), rotated);
  const otherBytes = codexCredentials('fixture-second-token', 'another-provider-user');
  await writeFile(codexAuth, otherBytes);
  const second = fromCli(run('import', 'codex'));
  assert.notEqual(first.accountId, second.accountId);
  assert.equal(await readFile(codexAuth, 'utf8'), otherBytes);
  await writeFile(codexAuth, rotated);
  const listed = fromCli(run('list', 'codex'));
  assert.equal(listed.activeAccountId, first.accountId);
  assert.deepEqual(listed.accounts.map(account => account.isActive), [true, false]);
  assert.equal(listed.schemaVersion, 1);
  assert.equal(listed.policy.enabled, false);
  const index = await readFile(join(directory, 'index.json'), 'utf8');
  assert.doesNotMatch(index + JSON.stringify(listed) + imported.stderr,
    /fixture-(codex|rotated|provider|workspace)|another-provider-user|reader@example/);
  if (process.platform !== 'win32') {
    for (const [path, mode] of [[directory, 0o700], [join(directory, 'secrets'), 0o700], [secret, 0o600],
      [join(directory, 'identity.key'), 0o600], [join(directory, 'index.json'), 0o600]]) {
      assert.equal((await lstat(path)).mode & 0o777, mode);
    }
  }
});

test('Claude import preserves its source and keeps expired sign-ins and Codex-only policy distinct', async t => {
  const { claudeAuth, run, accountDir } = await fixture(t);
  const bytes = JSON.stringify({ claudeAiOauth: {
    accessToken: fakeClaudeToken, refreshToken: fakeClaudeRefresh, expiresAt: 0, subscriptionType: 'max',
  } });
  await writeFile(claudeAuth, bytes);
  const result = run('import', 'claude');
  const summary = fromCli(result);
  assert.equal(summary.authState, 'expired');
  assert.equal(summary.planTier, 'Max');
  assert.equal(await readFile(claudeAuth, 'utf8'), bytes);
  assert.equal(await readFile(join(accountDir('claude'), 'secrets', summary.accountId + '.json'), 'utf8'), bytes);
  const state = fromCli(run('list', 'claude'));
  assert.equal(state.policy.codexBackgroundTokenRefresh, undefined);
  assert.equal(state.activeAccountId, summary.accountId);
  assert.doesNotMatch(JSON.stringify(state) + result.stderr, /fixture-claude-(access|refresh)/);
});

test('a default macOS Claude profile does not import a stale credential file', async t => {
  const { home, claude, claudeAuth, accountDir } = await fixture(t);
  const bytes = JSON.stringify({ claudeAiOauth: { accessToken: fakeClaudeToken, refreshToken: fakeClaudeRefresh } });
  await writeFile(claudeAuth, bytes);
  t.mock.method(paths, 'useClaudeKeychain', () => true);
  const vault = new FileAccountVault(new ClaudeCredentialFile(() => claude), home);
  await assert.rejects(vault.importCurrent(), /requires Keychain support/);
  assert.equal(await readFile(claudeAuth, 'utf8'), bytes);
  await assert.rejects(lstat(join(accountDir('claude'), 'secrets')), { code: 'ENOENT' });
});

test('concurrent CLI imports register the same account only once', async t => {
  const { codexAuth, env, accountDir } = await fixture(t);
  await writeFile(codexAuth, codexCredentials());
  const run = () => runAsync(process.execPath, [cli, 'accounts', 'import', 'codex'], { env, timeout: 8000 });
  const [first, second] = (await Promise.all([run(), run()])).map(result => JSON.parse(result.stdout));
  assert.deepEqual(first, second);
  assert.deepEqual(await readdir(join(accountDir('codex'), 'secrets')), [first.accountId + '.json']);
  const index = JSON.parse(await readFile(join(accountDir('codex'), 'index.json'), 'utf8'));
  assert.deepEqual(index.accounts, [first]);
});

test('a failed index write restores the previous saved credential', async t => {
  const { home, codex, codexAuth, accountDir } = await fixture(t);
  const vault = new FileAccountVault(new CodexCredentialFile(() => codex), home);
  const initial = codexCredentials();
  const updated = codexCredentials('fixture-rotated-token');
  await writeFile(codexAuth, initial);
  const saved = await vault.importCurrent('First label');
  await writeFile(codexAuth, updated);
  const write = files.writeAtomically;
  t.mock.method(files, 'writeAtomically', async (path, data, options) => {
    if (path.endsWith('index.json')) throw Object.assign(new Error('Fixture index failure'), { code: 'EIO' });
    return write(path, data, options);
  });
  await assert.rejects(vault.importCurrent('Second label'), { code: 'EIO' });
  assert.equal(await readFile(join(accountDir('codex'), 'secrets', saved.accountId + '.json'), 'utf8'), initial);
  assert.equal(await readFile(codexAuth, 'utf8'), updated);
  assert.equal((await vault.list()).accounts[0].label, 'First label');
});

test('a damaged index is quarantined with bounded copies and cannot be overwritten by import', async t => {
  const { codexAuth, run, accountDir } = await fixture(t);
  await writeFile(codexAuth, codexCredentials());
  const summary = fromCli(run('import', 'codex'));
  const directory = accountDir('codex');
  const index = join(directory, 'index.json');
  for (let attempt = 0; attempt < 4; attempt++) {
    await writeFile(index, `broken index ${attempt}`);
    const listed = run('list', 'codex');
    assert.deepEqual(fromCli(listed).accounts, []);
    assert.match(listed.stderr, /private quarantine copy/);
    assert.doesNotMatch(listed.stderr, /broken index|fixture-codex/);
  }
  const result = run('import', 'codex');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Restore a valid index/);
  assert.equal(await readFile(index, 'utf8'), 'broken index 3');
  assert.equal((await readdir(directory)).filter(name => name.startsWith('index.json.corrupt-')).length, 3);
  assert.deepEqual(await readdir(join(directory, 'secrets')), [summary.accountId + '.json']);
});

test('provider validation and vault path isolation reject unsafe imports', async t => {
  const { root, home, codexAuth, run } = await fixture(t);
  assert.deepEqual(fromCli(run('list', 'antigravity')).accounts, []);
  assert.match(run('import', 'antigravity').stderr, /Sign in to Antigravity and keep its local hub running/);
  await assert.rejects(lstat(home), { code: 'ENOENT' });
  await writeFile(codexAuth, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'fixture-private-key' }));
  const rejected = run('import', 'codex');
  assert.equal(rejected.status, 1);
  assert.doesNotMatch(rejected.stdout + rejected.stderr, /fixture-private-key/);
  await rm(join(home, 'accounts'), { recursive: true, force: true });
  const outside = join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(home, 'accounts'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(codexAuth, codexCredentials());
  const unsafe = run('import', 'codex');
  assert.equal(unsafe.status, 1);
  assert.match(unsafe.stderr, /regular directory/);
  assert.deepEqual(await readdir(outside), []);
});

test('Windows profile checks handle case differences, sibling profiles and other drives', () => {
  const user = 'C:\\Users\\Reader';
  assert.equal(isInsideWindowsProfile('c:\\users\\reader\\.agentdeck', user), true);
  assert.equal(isInsideWindowsProfile('C:\\Users\\ReaderBackup\\vault', user), false);
  assert.equal(isInsideWindowsProfile('D:\\AgentDeck', user), false);
});

async function twoCodexAccounts(t, clock = Date.now) {
  const setup = await fixture(t);
  const { home, codex, codexAuth, accountDir } = setup;
  const vault = new FileAccountVault(new CodexCredentialFile(() => codex), home, undefined, clock);
  const firstBytes = codexCredentials();
  const secondBytes = codexCredentials('fixture-second-token', 'another-provider-user');
  await writeFile(codexAuth, firstBytes);
  const first = await vault.importCurrent('First');
  await writeFile(codexAuth, secondBytes);
  const second = await vault.importCurrent('Second');
  return {
    ...setup, vault, first, second, firstBytes, secondBytes,
    backups: join(accountDir('codex'), 'backups'), pending: join(accountDir('codex'), 'switch.pending.json'),
    index: join(accountDir('codex'), 'index.json'),
  };
}

test('CLI switching and restoration preserve the newest Codex credential independently of exact backups', async t => {
  const { first, second, codexAuth, firstBytes, secondBytes, backups, accountDir, run } = await twoCodexAccounts(t);
  const result = run('switch', 'codex', first.accountId);
  const switched = fromCli(result);
  assert.deepEqual(switched.account, first);
  assert.equal(switched.changed, true);
  assert.match(switched.backupId, /^\d{8}T\d{6}Z-[\da-f]{12}$/);
  assert.equal(await readFile(join(backups, switched.backupId + '.json'), 'utf8'), secondBytes);
  assert.equal(await readFile(codexAuth, 'utf8'), firstBytes);
  assert.equal(fromCli(run('list', 'codex')).activeAccountId, first.accountId);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-(codex|second|provider|workspace)/);

  const rotated = JSON.stringify({ ...JSON.parse(codexCredentials('fixture-new-access-token')),
    last_refresh: new Date(Date.now() - 60_000).toISOString(),
  });
  await writeFile(codexAuth, rotated);
  assert.deepEqual(fromCli(run('switch', 'codex', first.accountId)), { account: first, changed: false });
  assert.equal(await readFile(codexAuth, 'utf8'), rotated);
  assert.equal((await readdir(backups)).length, 1);
  const switchedAway = fromCli(run('switch', 'codex', second.accountId));
  const secret = join(accountDir('codex'), 'secrets', first.accountId + '.json');
  assert.equal(await readFile(secret, 'utf8'), rotated);
  assert.equal(await readFile(join(backups, switchedAway.backupId + '.json'), 'utf8'), rotated);

  assert.equal(fromCli(run('switch', 'codex', first.accountId)).changed, true);
  assert.equal(await readFile(codexAuth, 'utf8'), rotated);
  const newer = JSON.stringify({ ...JSON.parse(codexCredentials('fixture-newer-access-token')), last_refresh: new Date().toISOString() });
  await writeFile(codexAuth, newer);
  assert.equal(fromCli(run('restore', 'codex', switchedAway.backupId)).changed, true);
  assert.equal(await readFile(codexAuth, 'utf8'), rotated);
  assert.equal(await readFile(secret, 'utf8'), newer);

  assert.equal(fromCli(run('switch', 'codex', second.accountId)).changed, true);
  assert.equal(fromCli(run('switch', 'codex', first.accountId)).changed, true);
  assert.equal(await readFile(codexAuth, 'utf8'), newer);
});

test('Claude switching supports a missing active credential file', async t => {
  const { claudeAuth, run } = await fixture(t);
  const bytes = JSON.stringify({ claudeAiOauth: { accessToken: fakeClaudeToken, refreshToken: fakeClaudeRefresh, expiresAt: Date.now() + 100_000 } });
  await writeFile(claudeAuth, bytes);
  const saved = fromCli(run('import', 'claude'));
  await rm(claudeAuth);
  const switched = fromCli(run('switch', 'claude', saved.accountId));
  assert.deepEqual(switched, { account: saved, changed: true });
  assert.equal(await readFile(claudeAuth, 'utf8'), bytes);
});

test('switch refuses Codex profiles configured for a different credential store', async t => {
  const { first, codex, codexAuth, backups, secondBytes, run } = await twoCodexAccounts(t);
  const config = join(codex, 'config.toml');
  for (const mode of ['keyring', 'auto', 'ephemeral']) {
    await writeFile(config, `cli_auth_credentials_store = "${mode}"\n`);
    const result = run('switch', 'codex', first.accountId);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires the file-based Codex credential store/);
    assert.equal(await readFile(codexAuth, 'utf8'), secondBytes);
    await assert.rejects(lstat(backups), { code: 'ENOENT' });
  }
  await writeFile(config, 'cli_auth_credentials_store = "file"\n');
  assert.equal(fromCli(run('switch', 'codex', first.accountId)).changed, true);
});

test('switch refuses both a corrupt credential and a different account copied into the saved file', async t => {
  const { accountDir, first, codexAuth, backups, secondBytes, run } = await twoCodexAccounts(t);
  const target = join(accountDir('codex'), 'secrets', first.accountId + '.json');
  for (const [invalid, error] of [['{ bad file', /credentials are malformed/], [secondBytes, /does not match the selected account/]]) {
    await writeFile(target, invalid);
    const result = run('switch', 'codex', first.accountId);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.equal(await readFile(codexAuth, 'utf8'), secondBytes);
    await assert.rejects(lstat(backups), { code: 'ENOENT' });
  }
});

test('a concurrent provider write prevents both a stale checkpoint and an atomic swap', async t => {
  const { first, codexAuth, vault, pending, index, second, secondBytes, accountDir } = await twoCodexAccounts(t);
  const external = codexCredentials('fixture-external-token', 'external-provider-user');
  const write = files.writeAtomically;
  let triggerPath = codexAuth;
  t.mock.method(files, 'writeAtomically', async (path, data, options) => {
    if (path === triggerPath) await writeFile(codexAuth, external);
    return write(path, data, options);
  });
  await assert.rejects(vault.switchTo(first.accountId), /sign-in changed during the switch/);
  assert.equal(await readFile(codexAuth, 'utf8'), external);
  assert.equal(JSON.parse(await readFile(index, 'utf8')).activeAccountId, second.accountId);
  await assert.rejects(lstat(pending), { code: 'ENOENT' });

  const saved = join(accountDir('codex'), 'secrets', second.accountId + '.json');
  triggerPath = saved;
  await writeFile(codexAuth, JSON.stringify({ ...JSON.parse(secondBytes), last_refresh: new Date().toISOString() }));
  await assert.rejects(vault.switchTo(first.accountId), /sign-in changed during the switch/);
  assert.equal(await readFile(codexAuth, 'utf8'), external);
  assert.equal(await readFile(saved, 'utf8'), secondBytes);
  assert.equal(JSON.parse(await readFile(index, 'utf8')).activeAccountId, second.accountId);
  await assert.rejects(lstat(pending), { code: 'ENOENT' });
});

test('a corrupt outgoing Codex copy does not block switching or backup restoration', async t => {
  const { first, second, codexAuth, vault, accountDir, firstBytes, secondBytes } = await twoCodexAccounts(t);
  const fresh = content => JSON.stringify({ ...JSON.parse(content), last_refresh: new Date().toISOString() });
  const secret = id => join(accountDir('codex'), 'secrets', id + '.json');
  await writeFile(codexAuth, fresh(secondBytes));
  await writeFile(secret(second.accountId), 'corrupt saved bytes');
  const switched = await vault.switchTo(first.accountId);
  assert.equal(switched.changed, true);
  assert.equal(await readFile(secret(second.accountId), 'utf8'), 'corrupt saved bytes');
  await writeFile(codexAuth, fresh(firstBytes));
  await writeFile(secret(first.accountId), secondBytes);
  assert.equal((await vault.restoreBackup(switched.backupId)).changed, true);
  assert.equal(await readFile(secret(first.accountId), 'utf8'), secondBytes);
});

test('a slow Codex refresh allows unrelated vault writes and protects the account being refreshed', { timeout: 5000 }, async t => {
  const { home, codex, codexAuth, first, second } = await twoCodexAccounts(t);
  let release;
  let started;
  const exchanged = new Promise(resolve => { started = resolve; });
  const finished = new Promise(resolve => { release = resolve; });
  const strategy = {
    candidate(content) {
      return content.includes(Buffer.from(fakeCodexToken)) ? { refreshToken: 'fixture-refresh-awaiting' } : undefined;
    },
    usesRefreshToken() { return false; },
    async exchange() { started(); await finished; },
  };
  const vault = new FileAccountVault(new CodexCredentialFile(() => codex, strategy), home);
  const settings = { enabled: false, weeklyRemainingThreshold: 5, fiveHourRemainingThreshold: null,
    lockDurationMinutes: 30, codexBackgroundTokenRefresh: true };
  await vault.updateAutoSwitchSettings(settings);
  const inactive = (await vault.list()).accounts.find(account => account.accountId === first.accountId);
  const pending = vault.readQuotaCredential(inactive);
  try {
    await Promise.race([exchanged, pending.then(() => assert.fail('Refresh never reached the exchange'))]);
    await vault.updateAutoSwitchSettings({ ...settings, weeklyRemainingThreshold: 9 });
    await vault.backupCurrent();
    await assert.rejects(vault.switchTo(first.accountId), /refreshing its credentials/);
    assert.equal((await vault.list()).activeAccountId, second.accountId);
    assert.match(await readFile(codexAuth, 'utf8'), /fixture-second-token/);
  } finally {
    release();
    await pending;
  }
  assert.equal((await vault.switchTo(first.accountId)).changed, true);
});

test('failed switch metadata publication restores the backed-up credential and leaves the index intact', async t => {
  const { first, second, codexAuth, vault, pending, index, secondBytes } = await twoCodexAccounts(t);
  const write = files.writeAtomically;
  t.mock.method(files, 'writeAtomically', async (path, data, options) => {
    if (path === index) throw Object.assign(new Error('Fixture index failure'), { code: 'EIO' });
    return write(path, data, options);
  });
  await assert.rejects(vault.switchTo(first.accountId), { code: 'EIO' });
  assert.equal(await readFile(codexAuth, 'utf8'), secondBytes);
  assert.equal(JSON.parse(await readFile(index, 'utf8')).activeAccountId, second.accountId);
  await assert.rejects(lstat(pending), { code: 'ENOENT' });
});

test('retry completes metadata for an interrupted switch with the expected credential', async t => {
  const { first, second, codexAuth, vault, pending, index, firstBytes, secondBytes, backups } = await twoCodexAccounts(t);
  const write = files.writeAtomically;
  const inject = t.mock.method(files, 'writeAtomically', async (path, data, options) => {
    if (path === index || (path === codexAuth && data.toString('utf8') === secondBytes)) {
      throw Object.assign(new Error('Fixture interrupted switch'), { code: 'EIO' });
    }
    return write(path, data, options);
  });
  await assert.rejects(vault.switchTo(first.accountId), /rollback could not finish/);
  assert.equal(await readFile(codexAuth, 'utf8'), firstBytes);
  assert.equal(JSON.parse(await readFile(index, 'utf8')).activeAccountId, second.accountId);
  assert.doesNotMatch(await readFile(pending, 'utf8'), /fixture-(codex|second|provider|workspace)/);
  await assert.rejects(vault.importCurrent(), /previous switch is pending/);
  inject.mock.restore();
  assert.deepEqual(await vault.switchTo(first.accountId), { account: first, changed: false });
  assert.equal(JSON.parse(await readFile(index, 'utf8')).activeAccountId, first.accountId);
  assert.equal((await readdir(backups)).length, 1);
  await assert.rejects(lstat(pending), { code: 'ENOENT' });
});

test('switch backup retention keeps the ten newest generated backups', async t => {
  let time = Date.UTC(2026, 11, 1, 6);
  const { first, second, vault, backups } = await twoCodexAccounts(t, () => time);
  const created = [];
  for (let index = 0; index < 12; index++) {
    time += 1000;
    const { backupId } = await vault.switchTo(index % 2 === 0 ? first.accountId : second.accountId);
    created.push(backupId + '.json');
  }
  assert.deepEqual((await readdir(backups)).sort(), created.slice(-10).sort());
});

test('CLI makes a private backup, lists only metadata, and restores exact bytes for the same account', async t => {
  const { first, vault, codexAuth, firstBytes, backups, run } = await twoCodexAccounts(t);
  await vault.switchTo(first.accountId);
  const saved = fromCli(run('backup', 'codex'));
  assert.match(saved.backupId, /^\d{8}T\d{6}Z-[\da-f]{12}$/);
  assert.ok(Number.isFinite(Date.parse(saved.createdAt)));
  assert.equal(await readFile(join(backups, saved.backupId + '.json'), 'utf8'), firstBytes);
  const rotated = codexCredentials('fixture-new-access-token');
  await writeFile(codexAuth, rotated);
  const result = run('restore', 'codex', saved.backupId);
  const restored = fromCli(result);
  assert.equal(restored.changed, true);
  assert.equal(restored.backupId, saved.backupId);
  assert.deepEqual(restored.account, first);
  assert.equal(await readFile(codexAuth, 'utf8'), firstBytes);
  assert.equal(await readFile(join(backups, restored.previousBackupId + '.json'), 'utf8'), rotated);
  const listed = fromCli(run('backup', 'codex', '--list'));
  assert.equal(listed.length, 3);
  assert.ok(listed.some(backup => backup.backupId === restored.previousBackupId));
  assert.ok(listed.some(backup => JSON.stringify(backup) === JSON.stringify(saved)));
  assert.doesNotMatch(JSON.stringify(listed) + result.stdout + result.stderr, /fixture-(codex|provider|workspace|new-access)/);
  assert.deepEqual(fromCli(run('restore', 'codex', saved.backupId)), { backupId: saved.backupId, changed: false, account: first });
  assert.deepEqual(fromCli(run('backup', 'codex', '--list')), listed);
});

test('restoring an API-key backup clears the saved-account active marker without adding an account', async t => {
  const { codexAuth, run, accountDir } = await fixture(t);
  const apiKeyBackup = JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'fixture-private-api-key' });
  await writeFile(codexAuth, apiKeyBackup);
  const saved = fromCli(run('backup', 'codex'));
  const subscriber = codexCredentials();
  await writeFile(codexAuth, subscriber);
  const account = fromCli(run('import', 'codex'));
  const restored = fromCli(run('restore', 'codex', saved.backupId));
  assert.equal(restored.account, undefined);
  assert.equal(restored.changed, true);
  assert.equal(await readFile(codexAuth, 'utf8'), apiKeyBackup);
  assert.equal(await readFile(join(accountDir('codex'), 'backups', restored.previousBackupId + '.json'), 'utf8'), subscriber);
  const listed = fromCli(run('list', 'codex'));
  const index = JSON.parse(await readFile(join(accountDir('codex'), 'index.json'), 'utf8'));
  assert.equal(index.activeAccountId, undefined);
  assert.deepEqual(listed.accounts, [{ ...account, isActive: false }]);
  assert.doesNotMatch(JSON.stringify(index) + JSON.stringify(restored), /fixture-private-api-key/);
});

test('restore rejects malformed, missing, and out-of-scope backups before altering the provider file', async t => {
  const { home, codexAuth, claudeAuth, run, accountDir } = await fixture(t);
  assert.deepEqual(fromCli(run('backup', 'claude', '--list')), []);
  await assert.rejects(lstat(home), { code: 'ENOENT' });
  const claudeBytes = JSON.stringify({ claudeAiOauth: { accessToken: fakeClaudeToken, refreshToken: fakeClaudeRefresh } });
  await writeFile(claudeAuth, claudeBytes);
  const claudeBackup = fromCli(run('backup', 'claude'));
  assert.deepEqual(fromCli(run('backup', 'claude', '--list')), [claudeBackup]);
  const invalidAttempt = run('restore', 'claude', '../auth.json');
  assert.equal(invalidAttempt.status, 1);
  assert.match(invalidAttempt.stderr, /Invalid account backup ID/);
  const missingAttempt = run('restore', 'codex', claudeBackup.backupId);
  assert.equal(missingAttempt.status, 1);
  assert.match(missingAttempt.stderr, /No account backup/);
  await assert.rejects(lstat(codexAuth), { code: 'ENOENT' });
  await writeFile(join(accountDir('claude'), 'backups', claudeBackup.backupId + '.json'), '{ broken file');
  const malformedAttempt = run('restore', 'claude', claudeBackup.backupId);
  assert.equal(malformedAttempt.status, 1);
  assert.match(malformedAttempt.stderr, /credentials are malformed/);
  assert.equal(await readFile(claudeAuth, 'utf8'), claudeBytes);
  assert.deepEqual(fromCli(run('backup', 'claude', '--list')), [claudeBackup]);
  assert.match(run('backup', 'antigravity').stderr, /managed by its local hub/);
  assert.deepEqual(fromCli(run('backup', 'antigravity', '--list')), []);
  const hubRestore = run('restore', 'antigravity', claudeBackup.backupId);
  assert.equal(hubRestore.status, 1);
  assert.match(hubRestore.stderr, /managed by its local hub/);
});

test('a failed restore retains the selected backup even when the rolling set is full', async t => {
  let time = Date.UTC(2026, 11, 1, 6);
  const { first, vault, firstBytes, secondBytes, codexAuth, index, backups } = await twoCodexAccounts(t, () => time);
  await vault.switchTo(first.accountId);
  time += 1000;
  const selected = await vault.backupCurrent();
  await writeFile(codexAuth, secondBytes);
  for (let count = 0; count < 9; count++) {
    time += 1000;
    await vault.backupCurrent();
  }
  assert.equal((await vault.listBackups()).at(-1).backupId, selected.backupId);
  const write = files.writeAtomically;
  const inject = t.mock.method(files, 'writeAtomically', async (path, data, options) => {
    if (path === index) throw Object.assign(new Error('Fixture index failure'), { code: 'EIO' });
    return write(path, data, options);
  });
  time += 1000;
  await assert.rejects(vault.restoreBackup(selected.backupId), { code: 'EIO' });
  assert.equal(await readFile(codexAuth, 'utf8'), secondBytes);
  assert.equal((await vault.listBackups()).length, 10);
  assert.equal(await readFile(join(backups, selected.backupId + '.json'), 'utf8'), firstBytes);
  inject.mock.restore();
  time += 1000;
  assert.equal((await vault.restoreBackup(selected.backupId)).changed, true);
  assert.equal(await readFile(codexAuth, 'utf8'), firstBytes);
  assert.equal((await vault.listBackups()).length, 10);
});

test('retry reconciles an interrupted restore to a sign-in outside the saved account index', async t => {
  const { vault, codexAuth, pending, index, first, firstBytes } = await twoCodexAccounts(t);
  const unindexed = codexCredentials('fixture-unindexed-token', 'unindexed-fixture-user');
  await writeFile(codexAuth, unindexed);
  const selected = await vault.backupCurrent();
  await vault.switchTo(first.accountId);
  const write = files.writeAtomically;
  const inject = t.mock.method(files, 'writeAtomically', async (path, data, options) => {
    if (path === index || (path === codexAuth && data.toString('utf8') === firstBytes)) {
      throw Object.assign(new Error('Fixture interrupted restore'), { code: 'EIO' });
    }
    return write(path, data, options);
  });
  await assert.rejects(vault.restoreBackup(selected.backupId), /rollback could not finish/);
  assert.equal(await readFile(codexAuth, 'utf8'), unindexed);
  const journal = JSON.parse(await readFile(pending, 'utf8'));
  assert.equal(journal.accountId, null);
  assert.equal(journal.sourceBackupId, selected.backupId);
  inject.mock.restore();
  assert.deepEqual(await vault.restoreBackup(selected.backupId), { backupId: selected.backupId, changed: false });
  assert.equal(JSON.parse(await readFile(index, 'utf8')).activeAccountId, undefined);
  await assert.rejects(lstat(pending), { code: 'ENOENT' });
});

test('rename updates saved account labels for file-backed and Antigravity vaults and validates RPC payloads', async t => {
  const { AntigravityAccountVault } = require('../dist/runtime/accounts/antigravity');
  const { parseAccountPanelRequest } = require('../dist/shared/rpc');
  const { home, codex, codexAuth } = await fixture(t);
  await writeFile(codexAuth, codexCredentials());
  const codexVault = new FileAccountVault(new CodexCredentialFile(() => codex), home);
  const saved = await codexVault.importCurrent();
  assert.equal(saved.label, 'Codex account 1');

  const renamed = await codexVault.rename(saved.accountId, 'Work Codex');
  assert.equal(renamed.label, 'Work Codex');
  assert.equal((await codexVault.list()).accounts[0].label, 'Work Codex');
  await assert.rejects(codexVault.rename('acct_0000000000000000', 'Other'), /No saved account/);
  await assert.rejects(codexVault.rename(saved.accountId, '   '), /account label/);

  const agyVault = new AntigravityAccountVault(home);
  const { state } = await agyVault.observe([{ identity: 'agy-fixture-id', plan: 'pro' }]);
  const agyId = state.accounts[0].accountId;
  assert.equal(state.accounts[0].label, 'Antigravity account 1');
  const renamedAgy = await agyVault.rename(agyId, 'Personal AGY');
  assert.equal(renamedAgy.label, 'Personal AGY');
  assert.equal((await agyVault.list()).accounts[0].label, 'Personal AGY');

  assert.deepEqual(
    parseAccountPanelRequest({ type: 'accounts:action', action: 'rename', provider: 'antigravity', accountId: agyId }),
    { type: 'accounts:action', action: 'rename', provider: 'antigravity', accountId: agyId },
  );
  assert.equal(
    parseAccountPanelRequest({ type: 'accounts:action', action: 'rename', provider: 'codex', accountId: 'bad-id' }),
    undefined,
  );
});
