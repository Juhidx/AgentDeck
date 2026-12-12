const assert = require('node:assert/strict');
const { mkdir, realpath, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { claudeUsageHandle, claudeUsageIdentityNamespace } = require('../dist/runtime/analytics/claude-identities');
const { ClaudeSessionSource } = require('../dist/runtime/analytics/claude-session-source');
const { AnalyticsStateStore } = require('../dist/runtime/analytics/state');
const { tempDirectory } = require('./helpers/fixture.cjs');
const { loadExtensionModule } = require('./helpers/vscode.cjs');

test('Claude resume resolves the indexed handle and uses a literal CLI argument or native extension URI', async t => {
  const directory = await realpath(await tempDirectory(t, 'AgentDeck Claude resume '));
  const cwd = join(directory, 'project with spaces');
  const profile = join(directory, 'profile with spaces');
  const transcriptDirectory = join(profile, 'projects', 'sample-project');
  await Promise.all([mkdir(cwd), mkdir(transcriptDirectory, { recursive: true })]);
  const id = 'c0decafe-1000-4000-8000-000000000001';
  const records = [
    { type: 'user', sessionId: id, cwd },
    { type: 'user', sessionId: 'other', cwd: directory },
    { type: 'assistant', sessionId: id, isSidechain: true, cwd: directory },
  ];
  await writeFile(join(transcriptDirectory, `${id}.jsonl`), records.map(record => JSON.stringify(record)).join('\n'));
  const state = new AnalyticsStateStore(join(directory, 'analytics'));
  const namespace = await state.handle('home', claudeUsageIdentityNamespace);
  const sessionKey = claudeUsageHandle(namespace, 'session', id);
  const source = new ClaudeSessionSource(() => [profile], state);
  assert.deepEqual(await source.resumeLocation(sessionKey, new AbortController().signal), { id, profile, cwd });
  assert.equal(await source.resumeLocation(id, new AbortController().signal), undefined);

  const termOptions = [];
  const links = [];
  let shown = 0;
  const workspace = { isTrusted: true, workspaceFolders: [{ uri: { scheme: 'file', fsPath: cwd } }] };
  const { ClaudeResume } = loadExtensionModule(t, 'claude-resume', {
    workspace,
    Uri: { from: value => value },
    extensions: { getExtension: extension => extension === 'anthropic.claude-code' ? {} : undefined },
    env: { uriScheme: 'vscode-insiders', openExternal: async uri => { links.push(uri); return true; } },
    window: { createTerminal: options => { termOptions.push(options); return { show: () => { shown++; } }; } },
  });
  const executable = join(directory, 'Node with spaces', 'node.exe');
  const script = join(directory, 'Claude with spaces', 'cli.js');
  const resume = new ClaudeResume(source, async () => ({ executable, args: [script] }), () => profile);
  assert.equal(await resume.open(sessionKey, 'cli', () => true), undefined);
  assert.deepEqual(termOptions, [{ name: 'Claude Code: Resume', shellPath: executable, shellArgs: [script, '--resume', id],
    cwd, env: { CLAUDE_CONFIG_DIR: profile } }]);
  assert.equal(shown, 1);

  assert.equal(await resume.open(sessionKey, 'extension', () => true), undefined);
  assert.deepEqual(links, [{ scheme: 'vscode-insiders', authority: 'anthropic.claude-code', path: '/open', query: `session=${id}` }]);
  workspace.workspaceFolders = [];
  assert.match(await resume.open(sessionKey, 'extension', () => true), /project folder/);
  const otherProfile = new ClaudeResume(source, async () => undefined, () => directory);
  assert.match(await otherProfile.open(sessionKey, 'extension', () => true), /another Claude profile/);
  assert.match(await otherProfile.open(sessionKey, 'cli', () => true), /PATH/);
  workspace.isTrusted = false;
  assert.match(await resume.open(sessionKey, 'cli', () => true), /Trust this workspace/);
  assert.equal(termOptions.length, 1);
  assert.equal(links.length, 1);
});

test('a late Claude resolution cannot launch a terminal after leaving Sessions', async t => {
  let complete;
  let signal;
  const source = { resumeLocation: (_key, requestSignal) => {
    signal = requestSignal;
    return new Promise(resolve => { complete = resolve; });
  } };
  const { ClaudeResume } = loadExtensionModule(t, 'claude-resume', { workspace: { isTrusted: true },
    window: { createTerminal: () => assert.fail('A cancelled operation cannot launch Claude.') } });
  const resume = new ClaudeResume(source, async () => ({ executable: 'fixture', args: [] }));
  const pending = resume.open('a'.repeat(32), 'cli', () => true);
  resume.cancel();
  assert.equal(signal.aborted, true);
  complete({ id: '00000000-0000-4000-8000-000000000001', profile: 'fixture', cwd: 'fixture' });
  assert.equal(await pending, undefined);
});
