const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { recentEvents } = require('../dist/runtime/event-store');
const { workspace, cli, temporaryHomes, run, success, readJson } = require('./helpers/hooks.cjs');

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

test('the installed and standalone launchers agree on exact hook stdout', async t => {
  const { env, launcher } = await temporaryHomes(t);
  success(run(env, 'runtime', 'install'));
  const standaloneHome = join(env.AGENTDECK_HOME, 'standalone');
  await fs.mkdir(standaloneHome);
  const standalone = join(standaloneHome, 'launcher.cjs');
  await fs.copyFile(launcher, standalone);

  const contracts = [
    ['codex', 'Stop', '{}\n'],
    ['codex', 'SubagentStop', '{}\n'],
    ['antigravity', 'PostToolUse', '{}\n'],
    ['cursor', 'subagentStart', '{"permission":"allow"}\n'],
    ['cursor', 'stop', '{}\n'],
    ['cursor', 'subagentStop', '{}\n'],
    ['cursor', 'beforeSubmitPrompt', ''],
  ];
  for (const [provider, event, stdout] of contracts) {
    for (const executable of [launcher, standalone]) {
      const result = spawnSync(process.execPath, [executable, 'hook', provider, event], {
        env, input: '{}', encoding: 'utf8', timeout: 8000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      assert.equal(result.stdout, stdout, `${provider} ${event} through ${executable}`);
    }
  }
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

test('session history survives an atomic replacement while a hook opens it', async t => {
  const { env } = await temporaryHomes(t);
  const { storeSessionEvent, readSessionEvents } = require('../dist/runtime/session-store');
  const event = { provider: 'antigravity', kind: 'agent.active', sourceEvent: 'PreInvocation',
    occurredAt: new Date().toISOString(), sessionId: 'concurrent-hooks', toolCallId: 'invocation:0:0', startsTurn: true };
  await storeSessionEvent(event, env.AGENTDECK_HOME);
  const directory = join(env.AGENTDECK_HOME, 'sessions');
  const [filename] = await fs.readdir(directory);
  const path = join(directory, filename);
  const replacement = join(directory, 'replacement.tmp');
  await fs.copyFile(path, replacement);

  const lstat = fs.lstat;
  let replaced = false;
  t.mock.method(fs, 'lstat', async candidate => {
    const listed = await lstat(candidate);
    if (candidate === path && !replaced) {
      await fs.rename(replacement, path);
      replaced = true;
    }
    return listed;
  });
  assert.deepEqual(await readSessionEvents(event, env.AGENTDECK_HOME), [event]);
  assert.equal(replaced, true);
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

test('a failed hook keeps neutral stdout and records only bounded operational diagnostics', async t => {
  const { env, launcher } = await temporaryHomes(t);
  success(run(env, 'runtime', 'install'));
  await fs.writeFile(join(env.AGENTDECK_HOME, 'events'), '');
  const stop = spawnSync(process.execPath, [launcher, 'hook', 'codex', 'Stop'], {
    env, encoding: 'utf8', windowsHide: true, timeout: 8000, input: JSON.stringify({
      hook_event_name: 'Stop', session_id: 'private-session', transcript_path: '/private/transcript',
    }),
  });
  assert.ifError(stop.error);
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(stop.stdout.trim(), '{}');
  assert.equal(stop.stderr, '');
  const directory = join(env.AGENTDECK_HOME, 'diagnostics');
  assert.deepEqual(await fs.readdir(directory), ['hook.json']);
  const { occurredAt, code, ...diagnostic } = await readJson(join(directory, 'hook.json'));
  assert.ok(Number.isFinite(Date.parse(occurredAt)));
  assert.match(code, /^(?:EEXIST|ENOTDIR)$/);
  assert.deepEqual(diagnostic, { component: 'hook', provider: 'codex' });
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
