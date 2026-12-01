const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { FileAccountVault } = require('../dist/runtime/accounts/vault');
const { ClaudeCredentialFile, CodexCredentialFile } = require('../dist/runtime/accounts/credentials');
const { isInsideWindowsProfile } = require('../dist/runtime/accounts/private-files');
const claudeTransport = require('../dist/runtime/quotas/claude-transport');
const files = require('../dist/runtime/files');

const cli = join(__dirname, '../dist/runtime/cli.js');
const runAsync = promisify(execFile);
const workspace = 'fixture-workspace-id';
const providerUser = 'fixture-provider-user';
const fakeCodexToken = 'fixture-codex-access-token';
const fakeClaudeToken = 'fixture-claude-access-token';
const fakeClaudeRefresh = 'fixture-claude-refresh-token';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'AgentDeck account vault '));
  t.after(() => rm(root, { force: true, recursive: true }));
  const home = join(root, 'vault');
  const codex = join(root, 'codex');
  const claude = join(root, 'claude');
  await Promise.all([mkdir(codex), mkdir(claude)]);
  const env = {
    ...process.env, AGENTDECK_HOME: home, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude,
    ANTIGRAVITY_HOME: join(root, 'antigravity'), NODE_OPTIONS: '',
  };
  const codexAuth = join(codex, 'auth.json');
  const claudeAuth = join(claude, '.credentials.json');
  const accountDir = provider => join(home, 'accounts', provider);
  const run = (...args) => spawnSync(process.execPath, [cli, 'accounts', ...args], { env, encoding: 'utf8', timeout: 8000 });
  return { root, home, codex, claude, codexAuth, claudeAuth, env, run, accountDir };
}

function codexCredentials(access = fakeCodexToken, user = providerUser) {
  const idToken = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': {
    chatgpt_user_id: user, chatgpt_plan_type: 'plus',
  } })).toString('base64url');
  return JSON.stringify({ auth_mode: 'chatgpt', tokens: {
    access_token: access, account_id: workspace, id_token: `fixture.${idToken}.signature`,
  } }, null, 2) + '\n';
}

function fromCli(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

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
  t.mock.method(claudeTransport, 'useClaudeKeychain', () => true);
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
  assert.match(run('import', 'antigravity').stderr, /managed by its local hub/);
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
