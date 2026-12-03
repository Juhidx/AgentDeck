const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { basename, dirname, join, resolve } = require('node:path');
const { test } = require('node:test');
const { defaultHookMigrationService } = require('../dist/runtime/hooks/config');
const { installRuntime } = require('../dist/runtime/install');
const { recentEvents, storeEvent } = require('../dist/runtime/event-store');
const { createTempHomes, runCli, tempDirectory, withEnvOverrides } = require('./helpers/fixture.cjs');

const workspace = resolve(__dirname, '..');
const cli = join(workspace, 'dist', 'runtime', 'cli.js');

async function temporaryHomes(t) {
  const { root: home, env: isolated } = await createTempHomes(t, "AgentDeck's hooks test ");
  const env = {
    ...isolated,
    AGENTDECK_HOME: join(home, 'runtime home'),
    CODEX_HOME: join(home, 'codex home'),
    CLAUDE_CONFIG_DIR: join(home, 'claude home'),
    ANTIGRAVITY_CONFIG_DIR: join(home, 'antigravity config'),
    ANTIGRAVITY_HOME: join(home, 'antigravity'),
    FLEET_DIR: join(home, 'fleet'),
  };
  await Promise.all([env.CODEX_HOME, env.CLAUDE_CONFIG_DIR].map(path => fs.mkdir(path)));
  return { home, env, launcher: join(env.AGENTDECK_HOME, 'launcher.cjs') };
}

function run(env, ...args) {
  return runCli(cli, env, args);
}

function success(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function readJson(path) {
  return JSON.parse(await fs.readFile(path, 'utf8'));
}

test('ordinary beats and Antigravity Stop without a prompt skip transcript and HTTP code', () => {
  const dispatchPath = join(workspace, 'dist', 'runtime', 'hooks', 'dispatch.js');
  const program = `
    const assert = require('node:assert/strict');
    const Module = require('node:module');
    const load = Module._load;
    const requested = [];
    Module._load = function (id, ...args) {
      requested.push(id);
      return load.call(this, id, ...args);
    };
    const { HookDispatcher } = require(process.argv[1]);
    (async () => {
      const observed = [];
      let payload = {
        hook_event_name: 'PostToolUse', session_id: 'session',
        conversationId: 'session', toolCall: { id: 'tool' },
      };
      const dispatcher = new HookDispatcher(undefined, {
        writeStdout() {},
        async readInput() { return payload; },
        async store(event) { observed.push([event.provider, event.sourceEvent]); },
        async notify() {},
      });
      for (const provider of ['codex', 'claude', 'antigravity']) await dispatcher.dispatch(provider, 'PostToolUse');
      payload = { conversationId: 'session', hookEventName: 'Stop', executionNum: 0 };
      await dispatcher.dispatch('antigravity', 'Stop');
      assert.deepEqual(observed, [
        ['codex', 'PostToolUse'], ['claude', 'PostToolUse'], ['antigravity', 'PostToolUse'], ['antigravity', 'Stop'],
      ]);
      assert.equal(requested.includes('node:http'), false);
      assert.equal(Object.keys(require.cache).some(path =>
        ['source', 'hub', 'transcripts'].some(name => path.endsWith('antigravity-' + name + '.js'))), false);
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const result = spawnSync(process.execPath, ['-e', program, dispatchPath], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('Antigravity cutover isolates scopes, preserves user hooks, and rolls back safely', async t => {
  const { env, home } = await temporaryHomes(t);
  const directory = join(home, 'project');
  const global = join(env.ANTIGRAVITY_CONFIG_DIR, 'hooks.json');
  const local = join(directory, '.agents', 'hooks.json');
  await Promise.all([env.ANTIGRAVITY_CONFIG_DIR, join(directory, '.agents')].map(path => fs.mkdir(path, { recursive: true })));
  const beat = 'node "C:/Some User/.local/share/frenemy/2.0.0/snitch/hooks/agent-beat.mjs" agy';
  const notifier = { type: 'command', command: 'node "C:/Some User/.vscode/extensions/kamalpulaparthi.notifier-0.3.1/bin/notifier.js" dispatch antigravity' };
  const userHook = { type: 'command', command: 'custom-handler' };
  const grouped = (...hooks) => [{ matcher: '*', hooks }];
  const source = {
    snitch: {
      PreInvocation: [{ type: 'command', command: beat + ' beat' }],
      PostToolUse: grouped(userHook, { type: 'command', command: beat }),
      Stop: [{ type: 'command', command: beat + ' done' }],
    },
    other: { Stop: [userHook] },
  };
  const localSource = {
    notifier: { PreToolUse: grouped(notifier), Stop: grouped(notifier, userHook) },
    PostToolUse: grouped(notifier, userHook),
  };
  const localBytes = JSON.stringify(localSource);
  await Promise.all([fs.writeFile(global, JSON.stringify(source)), fs.writeFile(local, localBytes)]);
  const workspaceArgs = ['--workspace', directory];
  const preview = success(run(env, 'hooks', 'plan', 'antigravity', '--replace-legacy'));
  assert.deepEqual(preview.legacy.map(({ event, owner }) => [event, owner]), [['PostToolUse', 'Frenemy'], ['Stop', 'Frenemy']]);
  assert.deepEqual(await readJson(global), source);
  success(run(env, 'runtime', 'install'));
  assert.match(run(env, 'hooks', 'apply', 'antigravity').stderr, /legacy hooks/);
  const applied = success(run(env, 'hooks', 'apply', 'antigravity', '--replace-legacy'));
  assert.equal(await fs.readFile(local, 'utf8'), localBytes);
  const active = await readJson(global);
  assert.deepEqual(active.snitch, { PreInvocation: source.snitch.PreInvocation, PostToolUse: grouped(userHook) });
  assert.deepEqual(active.other, source.other);
  assert.equal(active.agentdeck.PreInvocation[0].timeout, 5);
  assert.equal(active.agentdeck.PostToolUse[0].matcher, '*');
  assert.equal(active.agentdeck.Stop[0].type, 'command');
  await fs.writeFile(global, JSON.stringify({ ...active, agentdeck: {
    ...active.agentdeck, Stop: [{ hooks: [...active.agentdeck.Stop, userHook] }],
  } }));
  success(run(env, 'hooks', 'apply', 'antigravity'));
  const normalized = await readJson(global);
  assert.deepEqual(normalized.agentdeck.Stop, [{ hooks: [userHook] }, ...active.agentdeck.Stop]);
  // Restore the exact managed revision for the rollback checks below.
  await fs.writeFile(global, JSON.stringify(active, null, 2) + '\n');
  assert.deepEqual(success(run(env, 'hooks', 'apply', 'antigravity', '--replace-legacy')).changes, []);
  const appliedLocal = success(run(env, 'hooks', 'apply', 'antigravity', '--replace-legacy', ...workspaceArgs));
  assert.equal(appliedLocal.legacy.length, 3);
  const localActive = await readJson(local);
  assert.deepEqual(localActive.notifier, { Stop: grouped(userHook) });
  assert.deepEqual(localActive.PostToolUse, grouped(userHook));
  assert.deepEqual(localActive.agentdeck, active.agentdeck);
  assert.match(run(env, 'hooks', 'rollback', 'antigravity', appliedLocal.backup).stderr, /does not match/);
  await fs.appendFile(local, '\n');
  const edited = await fs.readFile(local);
  assert.match(run(env, 'hooks', 'rollback', 'antigravity', appliedLocal.backup, ...workspaceArgs).stderr, /changed after this backup/);
  assert.deepEqual(await fs.readFile(local), edited);
  success(run(env, 'hooks', 'remove', 'antigravity', ...workspaceArgs));
  delete localActive.agentdeck;
  assert.deepEqual(await readJson(local), localActive);
  success(run(env, 'hooks', 'rollback', 'antigravity', applied.backup));
  assert.deepEqual(await readJson(global), source);

  const disabled = { ...source, agentdeck: { ...active.agentdeck, enabled: false, Stop: [...active.agentdeck.Stop, userHook] } };
  const disabledBytes = JSON.stringify(disabled);
  await fs.writeFile(global, disabledBytes);
  const disabledPreview = success(run(env, 'hooks', 'plan', 'antigravity', '--replace-legacy'));
  assert.match(disabledPreview.notice, /namespace is disabled/);
  assert.ok(disabledPreview.legacy.length > 0);
  const refused = run(env, 'hooks', 'apply', 'antigravity', '--replace-legacy');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /namespace is disabled/);
  assert.equal(await fs.readFile(global, 'utf8'), disabledBytes);
  success(run(env, 'hooks', 'remove', 'antigravity'));
  assert.deepEqual(await readJson(global), { ...source, agentdeck: { enabled: false, Stop: [userHook] } });
});

test('the installed Antigravity hooks observe activity and deduplicate callbacks with stable identities', async t => {
  const { env, launcher } = await temporaryHomes(t);
  success(run(env, 'runtime', 'install'));
  const sessionId = 'agy-session';
  const input = {
    conversationId: sessionId, lastUserInput: 'private prompt', transcriptPath: '/private/transcript.jsonl',
  };
  function invoke(event, payload) {
    const result = spawnSync(process.execPath, [launcher, 'hook', 'antigravity', event], {
      env, input: typeof payload === 'string' ? payload : JSON.stringify({ ...input, ...payload }), encoding: 'utf8', timeout: 8000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, event === 'PostToolUse' ? '{}\n' : '');
  }
  const start = { hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 5 };
  const tool = { toolCall: { id: 'tool-1', args: { Cwd: '/private/path' } }, turnId: 'turn-1' };
  const stop = { hookEventName: 'Stop', fullyIdle: true, turnId: 'turn-1' };
  invoke('PreInvocation', start);
  invoke('PreInvocation', start);
  invoke('PostToolUse', tool);
  invoke('PostToolUse', tool);
  invoke('PostToolUse', '{invalid');
  invoke('Stop', { ...stop, fullyIdle: false });
  invoke('Stop', stop);
  invoke('Stop', stop);
  const completed = success(run(env, 'sessions'));
  assert.deepEqual(completed.map(row => [row.sessionId, row.status]), [[sessionId, 'finished']]);
  const alerts = success(run(env, 'alerts'));
  assert.deepEqual(alerts.history.map(entry => entry.event.turnId), ['turn-1']);
  invoke('PreInvocation', { ...start, initialNumSteps: 10 });
  assert.equal(success(run(env, 'sessions'))[0].status, 'active');
  invoke('Stop', { terminationReason: 'USER_CANCELED', turnId: 'turn-2' });
  const events = await recentEvents(env.AGENTDECK_HOME, 10);
  assert.deepEqual(events.map(event => [event.sourceEvent, event.kind]), [
    ['Stop', 'agent.interrupted'], ['PreInvocation', 'agent.active'], ['Stop', 'agent.finished'],
    ['PostToolUse', 'agent.active'], ['PreInvocation', 'agent.active'],
  ]);
  assert.ok(events.every(event => event.sessionId === sessionId));
  assert.doesNotMatch(JSON.stringify(events), /private/);
  await fs.writeFile(join(env.AGENTDECK_HOME, 'runtime', 'current.json'), '{invalid');
  invoke('PostToolUse', tool);
  invoke('PreInvocation', start);
  invoke('Stop', stop);
  assert.deepEqual(await recentEvents(env.AGENTDECK_HOME, 10), events);
});

test('Antigravity Stop commands from both scopes merge ID-less callbacks only with transcript evidence', async t => {
  const { env, home } = await temporaryHomes(t);
  env.HOME = env.USERPROFILE = join(home, 'provider home');
  env.ANTIGRAVITY_HOME = join(env.HOME, '.gemini', 'antigravity');
  success(run(env, 'runtime', 'install'));
  const directory = join(home, 'project');
  await fs.mkdir(directory);
  success(run(env, 'hooks', 'apply', 'antigravity'));
  success(run(env, 'hooks', 'apply', 'antigravity', '--workspace', directory));
  const user = await readJson(join(env.ANTIGRAVITY_CONFIG_DIR, 'hooks.json'));
  const project = await readJson(join(directory, '.agents', 'hooks.json'));
  assert.equal(user.agentdeck.Stop[0].command, project.agentdeck.Stop[0].command);

  const sessionId = 'agy-no-turn-id';
  const logs = join(env.ANTIGRAVITY_HOME, 'brain', sessionId, '.system_generated', 'logs');
  await fs.mkdir(logs, { recursive: true });
  const transcript = join(logs, 'transcript_full.jsonl');
  // An unrelated path from stdin must never be opened, even if it is readable.
  const external = join(env.HOME, 'outside-transcript.jsonl');
  const privatePrompt = 'A private fixture prompt';
  const input = {
    conversationId: sessionId, hookEventName: 'Stop', executionNum: 0,
    fullyIdle: true, lastUserInput: privatePrompt,
    transcriptPath: `~/.gemini/antigravity/brain/${sessionId}/.system_generated/logs/transcript_full.jsonl`,
  };
  const start = Date.now() - 10_000;
  const line = (offset, content = privatePrompt) => JSON.stringify({
    type: 'USER_INPUT', created_at: new Date(start + offset).toISOString(),
    content: `<USER_REQUEST>${content}</USER_REQUEST>\r\n<ADDITIONAL_METADATA>private fixture path</ADDITIONAL_METADATA>`,
  }) + '\n';
  const send = (scope, event, overrides = {}) => new Promise((resolve, reject) => {
    const { command } = scope.agentdeck[event][0];
    const child = spawn(command, {
      cwd: directory, env, shell: true, stdio: ['pipe', 'pipe', 'pipe'], timeout: 8000, windowsHide: true,
    });
    let output = '';
    let errors = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { errors += chunk; });
    child.once('error', reject);
    child.stdin.once('error', reject);
    child.once('close', (code, signal) => {
      if (code !== 0 || output || errors) reject(new Error(`${event} exited with ${code ?? signal}: ${output}${errors}`));
      else resolve();
    });
    child.stdin.end(JSON.stringify({ ...input, hookEventName: event, ...overrides }));
  });
  const stop = overrides => send(user, 'Stop', overrides);
  const stopFromBothScopes = () => Promise.all([stop(), send(project, 'Stop')]);
  await fs.writeFile(external, line(0));
  await fs.writeFile(join(logs, 'transcript.jsonl'), line(1000, 'Different compact transcript input'));
  await fs.writeFile(transcript, line(1000));
  await stopFromBothScopes();
  // A continuation and a later submission of the same text are independent.
  await stop({ executionNum: 1 });
  await fs.appendFile(transcript, line(2000));
  await send(project, 'PreInvocation', { initialNumSteps: 4, invocationNum: 0 });
  await send(project, 'PreInvocation', { initialNumSteps: 6, invocationNum: 1 });
  await stopFromBothScopes();
  // An observed new model call also separates two executions when the same
  // prompt was resubmitted and the transcript still contains the prior copy.
  await send(project, 'PreInvocation', { initialNumSteps: 10, invocationNum: 0 });
  const sessionFiles = join(env.AGENTDECK_HOME, 'sessions');
  const [sessionFile] = (await fs.readdir(sessionFiles)).filter(name => name.endsWith('.json'));
  const sessionPath = join(sessionFiles, sessionFile);
  const timeline = await readJson(sessionPath);
  const times = timeline.map(entry => entry.occurredAt);
  assert.deepEqual(times, [...times].sort());
  // Simulate older on-disk files that put all follow-up invocations last.
  await fs.writeFile(sessionPath, JSON.stringify([
    ...timeline.filter(entry => entry.startsTurn !== false),
    ...timeline.filter(entry => entry.startsTurn === false),
  ]));
  await stopFromBothScopes();
  // A stale local transcript cannot confirm a callback with a different prompt.
  await stop({ lastUserInput: 'different private prompt' });
  await stop({ lastUserInput: 'different private prompt' });
  // A matching transcript supplied outside the configured roots proves nothing.
  await stop({ transcriptPath: '~/outside-transcript.jsonl' });
  await stop({ transcriptPath: input.transcriptPath.slice(2) });

  const events = await recentEvents(env.AGENTDECK_HOME, 20);
  const alerts = success(run(env, 'alerts')).history;
  assert.equal(events.length, 11);
  assert.equal(alerts.length, 8);
  const identities = events.flatMap(event => event.dedupeId ? [event.dedupeId] : []);
  assert.equal(identities.length, 4);
  assert.equal(new Set(identities).size, 4);
  assert.ok(events.every(event => event.turnId === undefined));
  assert.doesNotMatch(JSON.stringify([events, alerts]), /private|outside-transcript/);
});

test('runtime install and extension sync repair corrupt installation pointers with three private copies', async t => {
  const { env } = await temporaryHomes(t);
  const { syncInstalledRuntime } = require('../dist/runtime/install');
  const runtime = join(env.AGENTDECK_HOME, 'runtime');
  const pointer = join(runtime, 'current.json');
  const initial = success(run(env, 'runtime', 'install'));
  const releases = join(runtime, 'releases');
  const staleStage = join(releases, '.staged-A123bc');
  const freshStage = join(releases, '.staged-B123cd');
  const linkedStage = join(releases, '.staged-C123de');
  const linkedTarget = join(env.AGENTDECK_HOME, 'external-stage-target');
  const staleTemp = join(runtime, '.agentdeck-00000000-0000-4000-8000-000000000001.tmp');
  const eventTempDir = join(env.AGENTDECK_HOME, '.tmp');
  const staleEventTemp = join(eventTempDir, basename(staleTemp));
  const unrelated = join(runtime, '.agentdeck-user.tmp');
  await Promise.all([staleStage, freshStage, eventTempDir, linkedTarget].map(path => fs.mkdir(path)));
  const release = join(releases, initial.release);
  await fs.symlink(linkedTarget, linkedStage, process.platform === 'win32' ? 'junction' : 'dir');
  await Promise.all([staleTemp, staleEventTemp, unrelated].map(path => fs.writeFile(path, 'fixture')));
  const stale = new Date(Date.now() - 48 * 60 * 60 * 1000);
  await Promise.all([staleTemp, staleEventTemp, staleStage, unrelated, linkedTarget].map(path => fs.utimes(path, stale, stale)));
  if (process.platform !== 'win32') await fs.lutimes(linkedStage, stale, stale);
  const damaged = ['broken JSON', '{"release":"invalid"}', '[]', 'null'];
  for (const [index, content] of damaged.entries()) {
    await fs.writeFile(pointer, content);
    const repaired = index === 0 ? await syncInstalledRuntime(env.AGENTDECK_HOME) : success(run(env, 'runtime', 'install'));
    assert.deepEqual(repaired, initial);
    assert.deepEqual(await readJson(pointer), initial);
  }
  const copies = (await fs.readdir(runtime)).filter(name => /^current\.json\.corrupt-\d+$/.test(name)).sort();
  for (const path of [staleTemp, staleEventTemp, staleStage]) await assert.rejects(fs.lstat(path), { code: 'ENOENT' });
  for (const path of [freshStage, unrelated, linkedStage, linkedTarget, release]) await fs.lstat(path);
  assert.equal((await fs.lstat(linkedStage)).isSymbolicLink(), true);
  assert.deepEqual(await Promise.all(copies.map(name => fs.readFile(join(runtime, name), 'utf8'))), damaged.slice(1));
  if (process.platform !== 'win32') {
    for (const name of copies) assert.equal((await fs.stat(join(runtime, name))).mode & 0o077, 0);
  }
});

test('bounded reads fill short reads, enforce slice limits and reject non-regular paths', async t => {
  const { home } = await temporaryHomes(t);
  const { readBoundedFile } = require('../dist/runtime/files');
  const path = join(home, 'reading');
  await fs.writeFile(path, '0123456789');
  const open = fs.open;
  const attempts = [];
  t.mock.method(fs, 'open', async (...args) => {
    const file = await open(...args);
    const read = file.read.bind(file);
    file.read = (buffer, offset, length, position) => {
      attempts.push(position);
      return read(buffer, offset, Math.min(2, length), position);
    };
    return file;
  });
  assert.equal((await readBoundedFile(path, { maxBytes: 5 })).bytes.toString(), '01234');
  assert.equal((await readBoundedFile(path, { maxBytes: 4, offset: 1 })).bytes.toString(), '1234');
  const tail = await readBoundedFile(path, { maxBytes: 5, tail: true, stable: true });
  assert.equal(tail.bytes.toString(), '56789');
  assert.equal(tail.offset, 5);
  assert.deepEqual(attempts, [0, 2, 4, 1, 3, 5, 7, 9]);
  await assert.rejects(readBoundedFile(path, { maxBytes: 5, whole: true }), /exceeds/);
  const linked = join(home, 'linked');
  if (process.platform === 'win32') {
    await fs.symlink(join(home, 'claude home'), linked, 'junction');
  } else {
    await fs.symlink(path, linked);
    const fifo = join(home, 'fifo');
    const created = spawnSync('mkfifo', [fifo]);
    assert.ifError(created.error);
    assert.equal(created.status, 0, created.stderr?.toString());
    await assert.rejects(readBoundedFile(fifo, { maxBytes: 5 }), /regular file/);
  }
  await assert.rejects(readBoundedFile(linked, { maxBytes: 5 }), /regular file/);
});

test('keeps the launcher and registered command usable through a runtime upgrade', async t => {
  const { home, env, launcher } = await temporaryHomes(t);
  const original = success(run(env, 'runtime', 'install'));
  success(run(env, 'hooks', 'apply', 'claude'));
  const config = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const configBefore = await fs.readFile(config);
  const launcherBefore = await fs.stat(launcher);

  const upgrade = join(home, 'new extension');
  for (const directory of ['runtime', 'shared']) {
    await fs.cp(join(workspace, 'dist', directory), join(upgrade, 'dist', directory), { recursive: true });
  }
  await fs.copyFile(join(workspace, 'LICENSE'), join(upgrade, 'LICENSE.txt'));
  await fs.copyFile(join(workspace, 'THIRD-PARTY-NOTICES.md'), join(upgrade, 'THIRD-PARTY-NOTICES.md'));
  await fs.writeFile(join(upgrade, 'package.json'), '{"version":"0.2.0"}');
  const install = spawnSync(process.execPath, [join(upgrade, 'dist', 'runtime', 'cli.js'), 'runtime', 'install'], {
    env, encoding: 'utf8', timeout: 8000,
  });
  assert.notEqual(success(install).release, original.release);
  assert.equal((await fs.stat(launcher)).mtimeMs, launcherBefore.mtimeMs);
  assert.deepEqual(await fs.readFile(config), configBefore);

  const expired = join(env.AGENTDECK_HOME, 'runtime', 'releases', '0'.repeat(64));
  await fs.mkdir(expired);
  const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await fs.utimes(expired, oldTime, oldTime);
  await fs.appendFile(join(upgrade, 'dist', 'runtime', 'launcher.js'), '\n// Updated launcher fixture.\n');
  const installModule = join(upgrade, 'dist', 'runtime', 'install.js');
  const synchronize = spawnSync(process.execPath, ['-e', 'require(process.argv[1]).syncInstalledRuntime().catch(error => { console.error(error); process.exitCode = 1; })', installModule], {
    env, encoding: 'utf8', timeout: 8000,
  });
  assert.equal(synchronize.status, 0, synchronize.stderr);
  assert.match(await fs.readFile(launcher, 'utf8'), /Updated launcher fixture/);
  assert.deepEqual(await fs.readFile(config), configBefore);
  await assert.rejects(fs.stat(expired), { code: 'ENOENT' });
  await fs.rm(upgrade, { recursive: true });

  const version = spawnSync(process.execPath, [launcher, '--version'], { env, encoding: 'utf8', timeout: 8000 });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), '0.2.0');
});

test('Claude cutover replaces Frenemy substart and subdone and preserves custom sibling hooks', async t => {
  const { env } = await temporaryHomes(t);
  const path = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const reporter = 'node "C:/Some User/.local/share/frenemy/2.0.0/snitch/hooks/claude-beat.mjs"';
  const userHook = { type: 'command', command: 'node "C:/Some User/custom/claude-beat.mjs" substart' };
  const source = { hooks: {
    SubagentStart: [{ matcher: '*', hooks: [userHook, { type: 'command', command: `${reporter} substart` }] }],
    SubagentStop: [{ hooks: [{ type: 'command', command: `${reporter} subdone` }] }],
  } };
  await fs.writeFile(path, JSON.stringify(source));
  const expected = ['SubagentStart', 'SubagentStop'];
  const plan = success(run(env, 'hooks', 'plan', 'claude', '--replace-legacy'));
  assert.deepEqual(plan.legacy.map(entry => entry.event), expected);
  success(run(env, 'runtime', 'install'));
  assert.match(run(env, 'hooks', 'apply', 'claude').stderr, /legacy hooks/);
  const applied = success(run(env, 'hooks', 'apply', 'claude', '--replace-legacy'));
  const active = await readJson(path);
  assert.deepEqual(active.hooks.SubagentStart[0], { matcher: '*', hooks: [userHook] });
  assert.equal(active.hooks.SubagentStart.length, 2);
  assert.equal(active.hooks.SubagentStop.length, 1);
  success(run(env, 'hooks', 'rollback', 'claude', applied.backup));
  assert.deepEqual(await readJson(path), source);
});

test('previews Codex cutover, removes only recognized helpers and reruns idempotently', async t => {
  const { env } = await temporaryHomes(t);
  const config = join(env.CODEX_HOME, 'hooks.json');
  const notifierPath = join(env.CODEX_HOME, 'extensions', 'kamalpulaparthi.notifier-0.3.1', 'bin', 'notifier.js');
  const notifier = `${JSON.stringify(process.execPath)} ${JSON.stringify(notifierPath)} dispatch codex`;
  const frenemyPath = 'C:/Users/example/.local/share/frenemy/2.0.0/snitch/hooks/agent-beat.mjs';
  const keep = { type: 'command', command: 'notify-mine', commandWindows: 'notify-mine.exe' };
  const similar = { type: 'command', command: `${JSON.stringify(process.execPath)} "C:/other/bin/notifier.js" dispatch codex` };
  const source = {
    description: 'private settings',
    hooks: {
      Stop: [{ matcher: 'custom', hooks: [keep, { type: 'command', command: notifier, commandWindows: notifier }] }],
      PostToolUse: [{ hooks: [{ type: 'command', command: `node "${frenemyPath}" codex` }, similar] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [keep] }],
    },
  };
  await fs.writeFile(config, JSON.stringify(source));
  const plan = success(run(env, 'hooks', 'plan', 'codex', '--replace-legacy'));
  assert.equal(plan.legacy.length, 2);
  assert.match(plan.notice, /\/hooks/);
  assert.ok(plan.changes.some(change => change.action === 'remove' && change.owner === 'Frenemy'));
  await assert.rejects(fs.stat(env.AGENTDECK_HOME), { code: 'ENOENT' });
  assert.deepEqual(await readJson(config), source);

  success(run(env, 'runtime', 'install'));
  assert.match(run(env, 'hooks', 'apply', 'codex').stderr, /legacy hooks/);
  const first = success(run(env, 'hooks', 'apply', 'codex', '--replace-legacy'));
  const installedBytes = await fs.readFile(config, 'utf8');
  const installed = JSON.parse(installedBytes);
  assert.equal(installed.description, source.description);
  assert.deepEqual(installed.hooks.PreToolUse, source.hooks.PreToolUse);
  assert.deepEqual(installed.hooks.Stop[0], { matcher: 'custom', hooks: [keep] });
  assert.equal(installed.hooks.Stop.length, 2);
  assert.deepEqual(installed.hooks.PostToolUse[0].hooks, [similar]);
  assert.equal(installed.hooks.PostToolUse[1].hooks[0].async, true);
  assert.equal(installed.hooks.Stop[1].hooks[0].async, undefined);
  assert.equal(installed.hooks.Interrupt[0].hooks[0].timeout, 3);
  assert.equal(installed.hooks.SessionEnd[0].hooks[0].timeout, 3);
  // An unrelated handler added after AgentDeck must not change its saved trust hash on re-apply.
  installed.hooks.Stop.push({ hooks: [{ type: 'command', command: 'my-custom-stop-handler' }] });
  const withAddedHandler = JSON.stringify(installed);
  await fs.writeFile(config, withAddedHandler);
  const second = success(run(env, 'hooks', 'apply', 'codex'));
  assert.deepEqual(second.changes, []);
  assert.equal(second.backup, undefined);
  assert.equal(await fs.readFile(config, 'utf8'), withAddedHandler);
  await fs.writeFile(config, installedBytes);
  success(run(env, 'hooks', 'rollback', 'codex', first.backup));
  assert.equal(await fs.readFile(config, 'utf8'), JSON.stringify(source));
});

test('Claude uninstall preserves permissions, third-party handlers, and matchers', async t => {
  const { env } = await temporaryHomes(t);
  const path = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const ownedByUser = { type: 'command', command: 'third-party hook-user-prompt.cjs' };
  const source = {
    permissions: { deny: ['Read(./secrets)'] },
    hooks: {
      UserPromptSubmit: [{ hooks: [ownedByUser] }],
      PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [ownedByUser] }],
      Notification: [{ matcher: 'idle_prompt', hooks: [ownedByUser] }],
    },
  };
  await fs.writeFile(path, JSON.stringify(source));
  success(run(env, 'runtime', 'install'));
  const applied = success(run(env, 'hooks', 'apply', 'claude'));
  const installed = await readJson(path);
  assert.equal(installed.hooks.Notification.length, 3);
  assert.ok(installed.hooks.StopFailure && installed.hooks.PostToolUseFailure && installed.hooks.SubagentStart);
  await fs.writeFile(path, JSON.stringify({ ...installed, model: 'user-change' }));
  assert.match(run(env, 'hooks', 'rollback', 'claude', applied.backup).stderr, /changed after this backup/);
  success(run(env, 'hooks', 'remove', 'claude'));
  assert.deepEqual(await readJson(path), { ...source, model: 'user-change' });
});

test('hook migrations retain the latest 25 backups and keep the latest edit reversible', async t => {
  const { env } = await temporaryHomes(t);
  success(run(env, 'runtime', 'install'));
  const directory = join(env.AGENTDECK_HOME, 'hook-backups');
  const config = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const original = '{"model":"fixture"}\n';
  await fs.writeFile(config, original);
  await fs.mkdir(directory);
  const ids = Array.from({ length: 26 }, (_, index) =>
    `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
  const stale = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const scratch = join(directory, `.agentdeck-${ids[0]}.tmp`);
  await fs.writeFile(scratch, 'interrupted write');
  await fs.utimes(scratch, stale, stale);
  for (const [index, id] of ids.entries()) {
    const path = join(directory, `${id}.json`);
    const time = new Date(stale.getTime() + index * 1000);
    await fs.writeFile(path, '{}');
    await fs.utimes(path, time, time);
  }
  await fs.writeFile(join(directory, 'keep.json'), '{}');

  const applied = success(run(env, 'hooks', 'apply', 'claude'));
  const retained = (await fs.readdir(directory)).sort();
  assert.deepEqual(retained, [...ids.slice(2).map(id => `${id}.json`), `${applied.backup}.json`, 'keep.json'].sort());
  assert.match(run(env, 'hooks', 'rollback', 'claude', ids[0]).stderr, /latest 25/);
  const backupPath = join(directory, `${applied.backup}.json`);
  const validBackup = await fs.readFile(backupPath);
  const installed = await fs.readFile(config);
  await fs.writeFile(backupPath, '{"truncated":');
  assert.match(run(env, 'hooks', 'rollback', 'claude', applied.backup).stderr, /backup does not match/);
  await fs.truncate(backupPath, 17 * 1024 * 1024);
  assert.match(run(env, 'hooks', 'rollback', 'claude', applied.backup).stderr, /backup does not match/);
  assert.deepEqual(await fs.readFile(config), installed);
  await fs.writeFile(backupPath, validBackup);
  success(run(env, 'hooks', 'rollback', 'claude', applied.backup));
  assert.equal(await fs.readFile(config, 'utf8'), original);
});

test('a failed or contended migration leaves the config intact and retains a backup', async t => {
  const { env } = await temporaryHomes(t);
  success(run(env, 'runtime', 'install'));
  const lock = join(env.CLAUDE_CONFIG_DIR, 'settings.json.agentdeck.lock');
  const path = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  await fs.writeFile(lock, String(process.pid));
  await fs.writeFile(path, '{"hooks":');
  assert.match(run(env, 'hooks', 'apply', 'claude').stderr, /holds/);
  await fs.unlink(lock);
  assert.match(run(env, 'hooks', 'apply', 'claude').stderr, /invalid JSON/);
  assert.equal(await fs.readFile(path, 'utf8'), '{"hooks":');

  const original = '{"model":"old"}';
  await fs.writeFile(path, original);
  withEnvOverrides(t, env);
  const realRename = fs.rename;
  const rename = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === path) throw Object.assign(new Error('simulated file in use'), { code: 'EPERM' });
    return realRename(from, to);
  });
  await assert.rejects(defaultHookMigrationService.configure('claude', 'apply'), /\(EPERM\)\. Backup [a-f0-9-]+/);
  rename.mock.restore();
  assert.equal(await fs.readFile(path, 'utf8'), original);

  const externalEdit = '{"model":"changed while applying"}';
  const realLink = fs.link;
  const link = t.mock.method(fs, 'link', async (from, to) => {
    if (to.startsWith(join(env.AGENTDECK_HOME, 'hook-backups'))) await fs.writeFile(path, externalEdit);
    await realLink(from, to);
  });
  await assert.rejects(defaultHookMigrationService.configure('claude', 'apply'), /Hook config was changed by another program/);
  link.mock.restore();
  assert.equal(await fs.readFile(path, 'utf8'), externalEdit);

  const applied = success(run(env, 'hooks', 'apply', 'claude'));
  success(run(env, 'hooks', 'rollback', 'claude', applied.backup));
  assert.equal(await fs.readFile(path, 'utf8'), externalEdit);
});

test('restricted hard links fall back for the launcher, backups, configs, and deduplicated events', async t => {
  const { env, launcher } = await temporaryHomes(t);
  withEnvOverrides(t, env);
  const denied = t.mock.method(fs, 'link', async () => {
    throw Object.assign(new Error('hard links denied'), { code: 'EPERM' });
  });
  await installRuntime(process.execPath);
  assert.ok((await fs.stat(launcher)).isFile());
  const applied = await defaultHookMigrationService.configure('codex', 'apply');
  assert.ok(await readJson(join(env.AGENTDECK_HOME, 'hook-backups', `${applied.backup}.json`)));
  assert.ok((await readJson(join(env.CODEX_HOME, 'hooks.json'))).hooks.Stop);

  const event = { provider: 'codex', sourceEvent: 'Stop', kind: 'agent.finished',
    sessionId: 'fixture', turnId: 'turn', occurredAt: new Date().toISOString() };
  await Promise.all([storeEvent(event), storeEvent(event)]);
  assert.deepEqual(await recentEvents(), [event]);
  assert.ok(denied.mock.callCount() >= 5);
});

test('a crashed owner can be recovered and a live owner retains its lock', async t => {
  const { env } = await temporaryHomes(t);
  const path = join(env.CLAUDE_CONFIG_DIR, 'settings.json.agentdeck.lock');
  const locks = join(workspace, 'dist', 'runtime', 'locks.js');
  const child = spawnSync(process.execPath, ['-e', 'require(process.argv[1]).withFileLock(process.argv[2], () => process.exit(0))', locks, path], {
    env, encoding: 'utf8', timeout: 8000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal((await fs.readdir(path)).length, 1);
  success(run(env, 'runtime', 'install'));
  success(run(env, 'hooks', 'apply', 'claude'));
  await assert.rejects(fs.stat(path), { code: 'ENOENT' });
  await fs.writeFile(path, String(child.pid));
  success(run(env, 'hooks', 'apply', 'claude'));
  await assert.rejects(fs.stat(path), { code: 'ENOENT' });

  const { withFileLock } = require(locks);
  await withFileLock(path, async () => {
    assert.match(run(env, 'hooks', 'apply', 'claude').stderr, /holds/);
    assert.equal((await fs.readdir(path)).length, 1);
  });
});

test('lock publish retry exhaustion reports LockBusyError and removes the staged owner', async t => {
  const { home } = await temporaryHomes(t);
  const { LockBusyError, withFileLock } = require('../dist/runtime/locks');
  const path = join(home, 'contended.lock');
  const publish = t.mock.method(fs, 'rename', async () => {
    throw Object.assign(new Error('lock publication blocked'), { code: 'EPERM' });
  });
  await assert.rejects(withFileLock(path, () => assert.fail('Unexpected lock acquisition')), LockBusyError);
  assert.equal(publish.mock.callCount(), 3);
  assert.deepEqual((await fs.readdir(home)).sort(), ['claude home', 'codex home']);
});

test('a changing legacy lock stays in place and never reaches publication', async t => {
  const { home } = await temporaryHomes(t);
  const { lockIsHeld } = require('../dist/runtime/locks');
  const path = join(home, 'legacy.lock');
  await fs.writeFile(path, '');
  const older = new Date(Date.now() - 120_000);
  await fs.utimes(path, older, older);
  const readFile = fs.readFile;
  t.mock.method(fs, 'readFile', async (...args) => {
    const snapshot = await readFile(...args);
    if (args[0] === path && snapshot === '') await fs.writeFile(path, String(process.pid));
    return snapshot;
  });
  assert.equal(await lockIsHeld(path), true);
  assert.equal(await readFile(path, 'utf8'), String(process.pid));
});

test('contended writers can wait for ownership without entering concurrently', async t => {
  const { home } = await temporaryHomes(t);
  const { LockBusyError, withFileLock } = require('../dist/runtime/locks');
  const path = join(home, 'writer.lock');
  let release;
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const owner = withFileLock(path, async () => {
    entered();
    await blocked;
  });
  await ready;
  let observed;
  const waiterObservedLock = new Promise(resolve => { observed = resolve; });
  let waiter;
  try {
    await assert.rejects(withFileLock(path, () => assert.fail('Unexpected lock acquisition')), LockBusyError);
    const readdir = fs.readdir;
    t.mock.method(fs, 'readdir', async (target, ...args) => {
      const entries = await readdir(target, ...args);
      if (target === path) observed();
      return entries;
    });
    waiter = withFileLock(path, () => 'committed', { retries: 12, baseDelayMs: 5, maxDelayMs: 20 });
    await Promise.race([waiterObservedLock, waiter]);
  } finally {
    release();
    await owner;
  }
  assert.equal(await waiter, 'committed');
});

test('Windows recovery treats a transient stat failure as lock contention', { skip: process.platform !== 'win32' }, async t => {
  const { home } = await temporaryHomes(t);
  const { LockBusyError, withFileLock } = require('../dist/runtime/locks');
  const path = join(home, 'writer.lock');
  const lstat = fs.lstat;
  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    const mock = t.mock.method(fs, 'lstat', (target, ...args) => {
      if (target === path) throw Object.assign(new Error('Fixture lock in use'), { code });
      return lstat(target, ...args);
    });
    await assert.rejects(withFileLock(path, () => assert.fail('Unexpected lock acquisition')), LockBusyError);
    mock.mock.restore();
  }
});

test('legacy recovery treats directory replacement reported as EPERM as contention', async t => {
  const { home } = await temporaryHomes(t);
  const { lockIsHeld } = require('../dist/runtime/locks');
  const path = join(home, 'legacy.lock');
  await fs.writeFile(path, '');
  const older = new Date(Date.now() - 120_000);
  await fs.utimes(path, older, older);
  const unlink = fs.unlink;
  t.mock.method(fs, 'unlink', async target => {
    if (target !== path) return unlink(target);
    await unlink(path);
    await fs.mkdir(path);
    throw Object.assign(new Error('Cannot unlink the successor directory'), { code: 'EPERM' });
  });
  assert.equal(await lockIsHeld(path), true);
  assert.equal((await fs.lstat(path)).isDirectory(), true);
});

test('Windows leader recovery checks stale owners, skips a fresh heartbeat, and sweeps old stages', { skip: process.platform !== 'win32' }, async t => {
  const { home } = await temporaryHomes(t);
  const { lockIsHeld, withFileLock } = require('../dist/runtime/locks');
  const path = join(home, 'leader.lock');
  const stage = await fs.mkdtemp(join(home, '.agentdeck-lock-'));
  const owner = join(path, `${process.pid}-00000000-0000-4000-8000-000000000000`);
  const stagedOwner = join(stage, `${process.pid}-00000000-0000-4000-8000-000000000001`);
  const heartbeat = join(owner, 'heartbeat');
  await Promise.all([fs.mkdir(owner, { recursive: true }), fs.mkdir(stagedOwner)]);
  await fs.writeFile(heartbeat, '');
  const older = new Date(Date.now() - 2 * 60 * 60 * 1000);
  let probeResult = older.valueOf() - 5000;
  let restricted = false;
  const probe = t.mock.method(childProcess, 'execFile', (file, _args, _options, callback) => {
    assert.match(file, /powershell\.exe$/i);
    if (restricted) callback(Object.assign(new Error('Unable to access process start time'), { code: 'EACCES' }));
    else callback(null, String(probeResult));
  });
  await Promise.all([path, stage].map(target => fs.utimes(target, older, older)));
  assert.equal(await lockIsHeld(path, true), true);
  assert.equal(await lockIsHeld(path, true), true);
  assert.equal(probe.mock.callCount(), 0);
  await fs.utimes(heartbeat, older, older);
  assert.equal(await lockIsHeld(path, true), true);
  assert.equal(probe.mock.callCount(), 1);
  probeResult = older.valueOf() + 5000;
  assert.equal(await withFileLock(path, () => 'recovered', { verifyOwnerIdentity: true, sweepStaging: true }), 'recovered');
  await assert.rejects(fs.lstat(stage), { code: 'ENOENT' });
  assert.equal(probe.mock.callCount(), 2);

  restricted = true;
  await withFileLock(path, async renew => {
    const [active] = await fs.readdir(path);
    const activeHeartbeat = join(path, active, 'heartbeat');
    await Promise.all([path, activeHeartbeat].map(target => fs.utimes(target, older, older)));
    await renew();
    assert.equal(await lockIsHeld(path, true), true);
    assert.equal(probe.mock.callCount(), 2);
    await fs.utimes(activeHeartbeat, older, older);
    assert.equal(await lockIsHeld(path, true), false);
    await assert.rejects(renew(), { code: 'ENOENT' });
  }, { lease: true });
  assert.equal(probe.mock.callCount(), 3);
});

test('Windows lock cleanup retries the owner and tolerates a busy empty lock directory', {
  skip: process.platform !== 'win32',
}, async t => {
  const { home } = await temporaryHomes(t);
  const { withFileLock } = require('../dist/runtime/locks');
  const lock = join(home, 'cleanup.lock');
  const remove = fs.rmdir;
  let ownerFailures = 0;
  const mock = t.mock.method(fs, 'rmdir', async path => {
    if (path === lock || (path.startsWith(lock + '\\') && ownerFailures++ === 0)) {
      throw Object.assign(new Error('Fixture lock in use'), { code: 'EBUSY' });
    }
    return remove(path);
  });
  assert.equal(await withFileLock(lock, () => 'committed'), 'committed');
  assert.deepEqual(await fs.readdir(lock), []);
  mock.mock.restore();
  assert.equal(await withFileLock(lock, () => 'recovered'), 'recovered');
});

test('legacy matching accepts installed Node paths and rejects appended shell commands', () => {
  const { legacyHookMatcher } = require('../dist/runtime/hooks/legacy');
  const cmd = '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\fixture\\.local\\share\\frenemy\\2.0.0\\snitch\\hooks\\claude-beat.mjs" substart';
  assert.equal(legacyHookMatcher.matchFrenemyBeatCommand(cmd, 'claude-beat', /^substart$/), 'Frenemy');
  const notifier = '/usr/bin/node /home/fixture/.vscode/extensions/kamalpulaparthi.notifier-0.3.1/bin/notifier.js dispatch codex';
  assert.equal(legacyHookMatcher.matchNotifierCommand(notifier, 'codex'), 'Notifier');
  assert.equal(legacyHookMatcher.matchNotifierCommand(`${notifier} && echo extra`, 'codex'), undefined);
  const { windowsShellCommand, matchesWindowsShellArguments } = require('../dist/runtime/command-line');
  const args = ['C:\\nodejs\\node.exe', 'C:\\agentdeck\\launcher.cjs', 'hook', 'kimi', 'Stop'];
  const direct = windowsShellCommand(args);
  assert.equal(direct, 'C:/nodejs/node.exe C:/agentdeck/launcher.cjs hook kimi Stop');
  assert.ok(matchesWindowsShellArguments(direct, args.slice(1)));
});

test('uninstall removes owned user and selected workspace hooks and preserves unrelated config', async t => {
  const { env, home } = await temporaryHomes(t);
  env.CURSOR_HOME = join(home, 'cursor');
  env.KIMI_CODE_HOME = join(home, 'kimi');
  const workspaceHome = join(home, 'project');
  await fs.mkdir(workspaceHome);
  const config = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const original = { permissions: { allow: ['Read'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-only' }] }] } };
  await fs.writeFile(config, JSON.stringify(original));
  success(run(env, 'runtime', 'install'));
  success(run(env, 'hooks', 'apply', 'claude'));
  success(run(env, 'hooks', 'apply', 'cursor', '--workspace', workspaceHome));
  const installed = await fs.readFile(config, 'utf8');
  assert.notEqual(run(env, 'uninstall', '--workspace', join(home, 'missing project')).status, 0);
  assert.equal(await fs.readFile(config, 'utf8'), installed);
  const removed = success(run(env, 'uninstall', '--workspace', workspaceHome));
  assert.equal(removed.length, 2);
  assert.ok(removed.every(plan => plan.backup));
  assert.deepEqual(await readJson(config), original);
  assert.deepEqual(success(run(env, 'uninstall', '--workspace', workspaceHome)), []);
  await assert.rejects(fs.stat(env.KIMI_CODE_HOME), { code: 'ENOENT' });
});

test('Codex short-budget hooks exit neutrally when the input pipe stays open', async t => {
  const { env } = await temporaryHomes(t);
  const child = spawn(process.execPath, [cli, 'hook', 'codex', 'SessionEnd'], { env, timeout: 2800 });
  t.after(() => child.kill());
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stdin.write('{"partial":');
  const { code, signal } = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual({ code, signal, stdout }, { code: 0, signal: null, stdout: '' });
});

test('Windows retries transient rename failures and rechecks concurrent changes', { skip: process.platform !== 'win32' }, async t => {
  const { home } = await temporaryHomes(t);
  const { writeAtomically } = require('../dist/runtime/files');
  const target = join(home, 'target');
  await fs.writeFile(target, 'old');
  const realRename = fs.rename;
  let remaining = 2;
  let confirmations = 0;
  const rename = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === target && remaining-- > 0) throw Object.assign(new Error('transient lock'), { code: 'EBUSY' });
    return realRename(from, to);
  });
  await writeAtomically(target, 'new', { beforePublish: async () => { confirmations++; } });
  assert.equal(confirmations, 3);
  assert.equal(await fs.readFile(target, 'utf8'), 'new');
  rename.mock.restore();
});

test('CLI reports a filesystem error code without exposing filesystem details', async t => {
  const { env } = await temporaryHomes(t);
  await fs.writeFile(env.AGENTDECK_HOME, 'fixture file');
  const result = run(env, 'runtime', 'install');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\((?:ENOTDIR|EEXIST|ENOENT)\)/);
  assert.doesNotMatch(result.stderr, /runtime home/);
});

test('event retention prunes old and excess records and recent reads skip corrupt or vanished files', async t => {
  const { env } = await temporaryHomes(t);
  const directory = join(env.AGENTDECK_HOME, 'events');
  await fs.mkdir(directory, { recursive: true });
  const now = Date.now();
  const file = index => join(directory, `${index.toString(16).padStart(64, '0')}.json`);
  for (let start = 0; start < 1005; start += 32) {
    await Promise.all(Array.from({ length: Math.min(32, 1005 - start) }, async (_, offset) => {
      const index = start + offset;
      const date = new Date(now - (1005 - index) * 1000);
      const record = { provider: 'codex', sourceEvent: 'Stop', kind: 'agent.finished',
        sessionId: `fixture-${index}`, occurredAt: date.toISOString() };
      await fs.writeFile(file(index), index === 1004 ? '{' : JSON.stringify(record));
      await fs.utimes(file(index), date, date);
    }));
  }
  const old = new Date(now - 8 * 24 * 60 * 60 * 1000);
  await fs.utimes(file(0), old, old);
  const { dismissSession } = require('../dist/runtime/live');
  const open = fs.open;
  const staged = [];
  t.mock.method(fs, 'open', (path, ...args) => {
    if (/^\.agentdeck-.*\.tmp$/.test(basename(path))) staged.push(dirname(path));
    return open(path, ...args);
  });

  let reads = 0;
  const realRead = fs.readFile;
  const reader = t.mock.method(fs, 'readFile', async (path, ...args) => {
    if (String(path).endsWith('.json')) reads++;
    if (path === file(1003)) await fs.unlink(path);
    return realRead(path, ...args);
  });
  const recent = await recentEvents(env.AGENTDECK_HOME);
  reader.mock.restore();
  assert.equal(recent.length, 50);
  assert.equal(recent[0].sessionId, 'fixture-1002');
  assert.equal(reads, 52);
  assert.ok((await fs.readdir(directory)).filter(name => name.endsWith('.json')).length <= 1000);
  await assert.rejects(fs.stat(file(0)), { code: 'ENOENT' });
  await assert.rejects(fs.stat(file(1)), { code: 'ENOENT' });
  const tempDir = join(env.AGENTDECK_HOME, '.tmp');
  assert.deepEqual(staged, [tempDir]);
  await dismissSession({ provider: 'codex', sessionId: recent[0].sessionId, last: recent[0] }, env.AGENTDECK_HOME);
  assert.equal(staged.at(-1), tempDir);
  assert.ok(!staged.includes(directory));
});

test('launcher records sanitized events concurrently and replies with neutral hook output', async t => {
  const { env, launcher } = await temporaryHomes(t);
  success(run(env, 'runtime', 'install'));
  success(run(env, 'hooks', 'apply', 'codex'));
  success(run(env, 'hooks', 'apply', 'claude'));
  const event = {
    hook_event_name: 'Stop', session_id: 'session-a', turn_id: 'turn-a',
    last_assistant_message: 'private message', transcript_path: '/private/transcript', cwd: '/same/workspace',
  };
  const variants = [event, event, { ...event, session_id: 'session-b' }];
  await Promise.all(variants.map(payload => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [launcher, 'hook', 'codex', 'Stop'], {
      env: { ...env, AGENTDECK_HOME: '' }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 8000,
    });
    let stdout = '';
    let stderr = '';
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => {
      try {
        assert.equal(code, 0);
        assert.equal(stdout.trim(), '{}');
        assert.equal(stderr, '');
        resolve();
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify(payload));
  })));

  const { command, args } = (await readJson(join(env.CLAUDE_CONFIG_DIR, 'settings.json'))).hooks.Notification[0].hooks[0];
  const notification = spawnSync(command, args, {
    env, encoding: 'utf8', input: '{"hook_event_name":"Notification","session_id":"session-c","notification_type":"permission_prompt"}',
    timeout: 8000,
  });
  assert.equal(notification.status, 0, notification.stderr);
  assert.equal(notification.stdout, '');

  const { hooks: codexHooks } = await readJson(join(env.CODEX_HOME, 'hooks.json'));
  const codexCommand = codexHooks.SubagentStop[0].hooks[0];
  const win = process.platform === 'win32';
  const shell = win ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/sh';
  const shellArgs = win ? ['-NoProfile', '-NonInteractive', '-Command', codexCommand.commandWindows] : ['-c', codexCommand.command];
  const shellResult = spawnSync(shell, shellArgs, {
    env, encoding: 'utf8', timeout: 8000,
    input: '{"hook_event_name":"SubagentStop","session_id":"session-a","turn_id":"turn-a","agent_id":"agent-a"}',
  });
  assert.equal(shellResult.status, 0, shellResult.stderr);
  assert.equal(shellResult.stdout.trim(), '{}');

  const recorded = success(run(env, 'events'));
  assert.deepEqual(recorded.map(item => item.sessionId).sort(), ['agent-a', 'session-a', 'session-b', 'session-c']);
  assert.equal(recorded.find(item => item.sessionId === 'agent-a').parentSessionId, 'session-a');
  assert.equal(recorded.find(item => item.sessionId === 'session-c').kind, 'agent.needsInput');
  assert.doesNotMatch(JSON.stringify(recorded), /private|workspace/);

  const subagent = spawnSync(process.execPath, [launcher, 'hook', 'codex', 'SubagentStop'], {
    env, encoding: 'utf8', input: 'malformed', timeout: 8000,
  });
  assert.equal(subagent.status, 0);
  assert.equal(subagent.stdout.trim(), '{}');
  assert.equal(subagent.stderr, '');
});

test('OOP hook adapters extend dispatch and migration polymorphically through HookProviderRegistry', async t => {
  const { home, env } = await temporaryHomes(t);
  withEnvOverrides(t, env);

  const { JsonHookAdapter } = require('../dist/runtime/hooks/adapter');
  const { HookMigrationService } = require('../dist/runtime/hooks/config');
  const { HookDispatcher } = require('../dist/runtime/hooks/dispatch');
  const { defaultHookRegistry, HookProviderRegistry } = require('../dist/runtime/hooks/registry');

  assert.deepEqual(defaultHookRegistry.list().map(adapter => adapter.provider), ['codex', 'claude', 'antigravity', 'cursor', 'kimi']);
  assert.equal(defaultHookRegistry.get('cursor').supportsWorkspace, true);
  assert.equal(defaultHookRegistry.get('codex').supportsWorkspace, false);

  const customConfig = join(home, 'custom-hooks.json');
  class FixtureHookAdapter extends JsonHookAdapter {
    provider = 'codex';
    configPath() { return customConfig; }
    stdoutResponse(eventName) { return eventName === 'Stop' ? '{"ok":true}' : undefined; }
    normalizeEvent(eventName, input) {
      if (eventName !== 'Stop' || !input || typeof input !== 'object') return undefined;
      return {
        provider: 'codex',
        kind: 'agent.finished',
        sourceEvent: eventName,
        occurredAt: '2026-12-01T00:00:00.000Z',
        sessionId: String(input.session_id),
      };
    }
    planConfig({ snapshot, mode, launcher }) {
      const doc = this.parseJsonDocument(snapshot);
      const installed = doc.agentdeck === launcher;
      if (mode === 'remove') {
        if (!installed) return { changes: [], legacy: [] };
        const next = { ...doc };
        delete next.agentdeck;
        return { changes: [{ action: 'remove', event: 'Stop', owner: 'AgentDeck' }], legacy: [], content: `${JSON.stringify(next, null, 2)}\n` };
      }
      if (installed) return { changes: [], legacy: [] };
      return {
        changes: [{ action: 'add', event: 'Stop', owner: 'AgentDeck' }],
        legacy: [],
        content: `${JSON.stringify({ ...doc, agentdeck: launcher }, null, 2)}\n`,
      };
    }
  }

  const adapter = new FixtureHookAdapter();
  const registry = new HookProviderRegistry([adapter]);
  assert.throws(() => registry.register(adapter), /already registered/);

  const stdoutChunks = [];
  const storedEvents = [];
  const alertedEvents = [];
  const dispatcher = new HookDispatcher(registry, {
    env: { AGENTDECK_RELAY_JOB_ID: '57dc63be721f4a20' },
    writeStdout: text => stdoutChunks.push(text),
    readInput: async () => ({ session_id: 'oop-session' }),
    store: async event => { storedEvents.push(event); },
    notify: async event => { alertedEvents.push(event); },
  });
  await dispatcher.dispatch('codex', 'Stop');
  assert.deepEqual(stdoutChunks, ['{"ok":true}\n']);
  assert.equal(storedEvents.length, 1);
  assert.equal(storedEvents[0].sessionId, 'oop-session');
  assert.equal(storedEvents[0].relayJobId, '57dc63be721f4a20');
  assert.equal(alertedEvents.length, 1);
  assert.equal(alertedEvents[0].relayJobId, undefined);

  await installRuntime(process.execPath);
  const service = new HookMigrationService(registry);
  const applied = await service.configure('codex', 'apply');
  assert.equal(applied.changes.length, 1);
  assert.ok(applied.backup);
  assert.deepEqual((await service.configure('codex', 'apply')).changes, []);
  await service.rollback('codex', applied.backup);
  await assert.rejects(fs.stat(customConfig), { code: 'ENOENT' });
  await service.configure('codex', 'apply');
  const [removed] = await service.removeAll();
  assert.equal(removed.path, customConfig);
  assert.deepEqual(removed.changes, [{ action: 'remove', event: 'Stop', owner: 'AgentDeck' }]);
  assert.deepEqual(await service.removeAll(), []);
});
test('runtime sync bootstraps a clean home with standalone Node on PATH', async t => {
  const { dirname, delimiter } = require('node:path');
  const { syncInstalledRuntime, installedRuntime, launcherPath } = require('../dist/runtime/install');
  const home = await tempDirectory(t, 'AgentDeck runtime setup ');

  const realNode = process.execPath;
  const originalPath = process.env.PATH;
  t.after(() => {
    process.execPath = realNode;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  process.execPath = join(home, 'Code.exe');
  process.env.PATH = join(home, 'empty');
  assert.equal(await syncInstalledRuntime(home), null);
  assert.equal(await installedRuntime(home), null);

  process.env.PATH = [dirname(realNode), process.env.PATH].join(delimiter);
  const runtime = await syncInstalledRuntime(home);
  assert.equal(runtime.node, realNode);
  assert.deepEqual(await installedRuntime(home), runtime);
  assert.ok((await fs.readFile(launcherPath(home), 'utf8')).includes('current.json'));
  assert.deepEqual(await syncInstalledRuntime(home), runtime);
});
