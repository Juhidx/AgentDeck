const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { link, mkdir, readFile, realpath, symlink, unlink, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { dirname, isAbsolute, join } = require('node:path');
const { createInterface } = require('node:readline');
const { test } = require('node:test');
const { createTempHomes, eventually, runCli, withEnvOverrides } = require('../helpers/fixture.cjs');

const prompt = 'Read the AgentDeck KAP fixture';
const profile = 'agentdeck-consult-fixture';
const consultTools = ['Glob', 'Grep', 'Read'];
const reply = 'Fixture reply';
const fixtureReadMarker = 'AgentDeck isolated workspace fixture marker';
const heldPrompt = 'Keep this fixture turn active for Relay cancellation';

test('native Kimi applies profile precedence and exposes file permission requests', { timeout: 30_000 }, async t => {
  const command = process.env.AGENTDECK_TEST_KIMI;
  assert.ok(command && isAbsolute(command), 'Set AGENTDECK_TEST_KIMI to an absolute Kimi executable or npm main.mjs path.');
  const { root, env } = await createTempHomes(t, 'AgentDeck Kimi compatibility ');
  const workspace = join(root, 'workspace');
  const stage = join(root, 'stage');
  const stagedFile = join(stage, 'target file.txt');
  const outsideFile = join(root, 'unassigned.txt');
  const shadowWorkspace = join(root, 'project-profile');
  const projectFile = join(shadowWorkspace, 'fixture.txt');
  const outsideSearch = join(root, 'outside-search');
  const outsideSearchName = 'outside-search-fixture.txt';
  const agents = join(env.KIMI_CODE_HOME, 'agents');
  await Promise.all([mkdir(workspace), mkdir(stage), writeProfile(agents, consultTools),
    writeProfile(join(shadowWorkspace, '.kimi-code', 'agents'), ['Read'])]);
  const writeProfileName = 'agentdeck-write-fixture';
  const writePrompt = 'Run the staged file permission fixture';
  const searchPrompt = 'Run the scoped search permission fixture';
  await Promise.all([writeProfile(agents, ['Write'], writeProfileName), writeFile(stagedFile, 'original'),
    writeFile(outsideFile, 'original')]);
  await writeFile(projectFile, `${fixtureReadMarker}\n`);
  await mkdir(outsideSearch);
  await writeFile(join(outsideSearch, outsideSearchName), `${fixtureReadMarker} outside\n`);
  await symlink(outsideSearch, join(shadowWorkspace, 'linked-search'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeAskRules(env.KIMI_CODE_HOME, ['Grep', 'Glob']);

  const requests = [];
  const model = createServer((request, response) => {
    void replyAsFixtureModel(request, response, requests, projectFile, reply, {
      prompt: writePrompt, paths: [stagedFile, outsideFile],
    }, {
      prompt: searchPrompt, operations: () => [
        { name: 'Grep', path: shadowWorkspace, args: { pattern: fixtureReadMarker, output_mode: 'content' } },
        { name: 'Glob', path: shadowWorkspace, args: { pattern: '*.txt' } },
      ],
    }).catch(() => response.destroy());
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const modelOrigin = `http://127.0.0.1:${model.address().port}/v1`;
  // Select only the OS paths and fixture homes needed by this process. Provider
  // credentials and proxy overrides from the caller must stay out of the probe.
  const childEnv = {
    PATH: env.PATH, SystemRoot: env.SystemRoot, TEMP: root, TMP: root,
    HOME: root, USERPROFILE: root, APPDATA: env.APPDATA, LOCALAPPDATA: env.LOCALAPPDATA,
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: join(root, 'xdg-data'),
    KIMI_CODE_HOME: env.KIMI_CODE_HOME, KIMI_DISABLE_TELEMETRY: '1',
    KIMI_MODEL_NAME: 'fixture', KIMI_MODEL_API_KEY: 'fixture', KIMI_MODEL_PROVIDER_TYPE: 'openai',
    KIMI_MODEL_BASE_URL: modelOrigin,
  };
  const args = ['web', '--json', '--no-open', '--host', '127.0.0.1', '--port', '0'];
  const useNode = command.endsWith('.mjs');
  const child = spawn(useNode ? process.execPath : command, useNode ? [command, ...args] : args,
    { cwd: workspace, env: childEnv, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const stopped = once(child, 'close').catch(() => undefined);
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await once(lines, 'line', { signal: AbortSignal.any([
      t.signal, AbortSignal.timeout(10_000), abortedWhenChildStops(stopped),
    ]) });
    const { origin, token, kimi_agent_protocol_version: version } = JSON.parse(line);
    const address = new URL(origin);
    assert.equal(address.protocol, 'http:');
    assert.equal(address.hostname, '127.0.0.1');
    assert.equal(address.origin, origin);
    assert.ok(typeof token === 'string' && token.length > 0);
    assert.equal(version, '1.0.0');
    const call = (path, body, bearer = token) => requestKap(origin, bearer, path, body, t.signal);
    const anonymous = await call('/api/v1/sessions', {}, '');
    assert.equal(anonymous.status, 401);

    const open = (selected, directory = workspace, workspaceRoot = directory) => call('/api/v1/sessions', {
      workspace_root: workspaceRoot, environment_id: 'local', environment_cwd: directory,
      agent_config: { profile: selected, permission_mode: 'manual' },
    });
    const missing = await open('agentdeck-missing-fixture');
    assert.notEqual(missing.code, 0);
    assert.match(missing.msg, /Unknown agent profile/);
    assert.equal(requests.length, 0);

    async function offeredTools(directory, input, workspaceRoot) {
      const session = await open(profile, directory, workspaceRoot);
      assert.equal(session.code, 0);
      assert.ok(typeof session.data?.id === 'string' && session.data.id.length > 0);
      const path = `/api/v1/sessions/${encodeURIComponent(session.data.id)}`;
      const submitted = await call(`${path}/prompts`, { content: [{ type: 'text', text: input }] });
      assert.equal(submitted.code, 0);
      const modelRequest = await eventually(() => requests.find(record => hasFixtureMessage(record, input)),
        { message: 'Kimi did not send the fixture prompt to the local model.' });
      const turn = await eventually(async () => {
        const history = await call(`${path}/agents/main/turns`);
        return history.data?.turns?.find(item => item.status === 'ended');
      }, { message: 'Kimi did not publish the completed turn.' });
      assert.equal(turn.outcome, 'completed');
      assert.deepEqual(turn.items.filter(item => item.type === 'assistant_message').map(item => item.text), [reply]);
      return modelRequest.tools.map(tool => tool.function.name).sort();
    }

    assert.deepEqual(await offeredTools(workspace, `${prompt} at ${projectFile}`), consultTools);
    assert.ok(requests.some(record => hasFixtureMessage(record, fixtureReadMarker)));
    // The local environment's cwd is where the project profile is discovered,
    // even if the request supplies a separate workspace registration root.
    assert.deepEqual(await offeredTools(shadowWorkspace, 'Read using the fixture project profile', workspace), ['Read']);
    const stagedSession = await open(writeProfileName);
    assert.equal(stagedSession.code, 0);
    const path = `/api/v1/sessions/${stagedSession.data.id}`;
    const sent = await call(`${path}/prompts`, { content: [{ type: 'text', text: writePrompt }] });
    assert.equal(sent.code, 0);
    const pending = (sessionPath, id) => eventually(async () => {
      const history = await call(`${sessionPath}/agents/main/turns`);
      return history.data?.turns?.flatMap(turn => turn.items).find(entry => entry.item_id === id && entry.stage === 'awaiting_approval');
    }, { attempts: 50, message: `No approval for ${id}` });
    const first = await pending(path, 'fixture_tool_0');
    assert.equal(first.display.path, stagedFile.replaceAll('\\', '/'));
    assert.equal(await readFile(stagedFile, 'utf8'), 'original');
    const approval = await call(`${path}/interactions/${first.interaction_id}`, { kind: 'approval', decision: 'approved' });
    assert.equal(approval.data?.outcome, 'approved');
    const second = await pending(path, 'fixture_tool_1');
    assert.equal(second.display.path, outsideFile.replaceAll('\\', '/'));
    assert.equal(await readFile(stagedFile, 'utf8'), 'changed');
    assert.equal(await readFile(outsideFile, 'utf8'), 'original');

    const searchSession = await open(profile);
    assert.equal(searchSession.code, 0);
    const searchPath = `/api/v1/sessions/${searchSession.data.id}`;
    assert.equal((await call(`${searchPath}/prompts`, { content: [{ type: 'text', text: searchPrompt }] })).code, 0);
    for (const [index, name] of ['Grep', 'Glob'].entries()) {
      const approval = await pending(searchPath, `fixture_tool_${index}`);
      assert.equal(approval.name, name);
      assert.equal(approval.display.kind, 'file_io');
      assert.equal(approval.display.operation, name.toLowerCase());
      assert.equal(approval.display.path, shadowWorkspace.replaceAll('\\', '/'));
      assert.equal((await call(`${searchPath}/interactions/${approval.interaction_id}`, {
        kind: 'approval', decision: 'approved',
      })).data?.outcome, 'approved');
    }
    const searchResult = await eventually(() => requests.find(record => hasFixtureMessage(record, searchPrompt) &&
      record.messages.filter(message => message.role === 'tool').length === 2));
    const searchOutput = searchResult.messages.filter(message => message.role === 'tool');
    assert.ok(JSON.stringify(searchOutput[0]).includes(fixtureReadMarker));
    assert.ok(JSON.stringify(searchOutput[1]).includes('fixture.txt'));
    assert.ok(!JSON.stringify(searchOutput).includes(outsideSearchName));
  } finally {
    lines.close();
    child.kill();
    await stopped;
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
  }
});

test('installed Relay runs, cancels and recovers Kimi jobs in private homes', { timeout: 85_000 }, async t => {
  const command = process.env.AGENTDECK_TEST_KIMI;
  assert.ok(command && isAbsolute(command), 'Set AGENTDECK_TEST_KIMI to an absolute Kimi Code path.');
  const { root, env } = await createTempHomes(t, 'AgentDeck durable Kimi ');
  const project = join(root, 'project');
  await mkdir(project);
  const workspace = await realpath(project);
  const projectFile = join(workspace, 'fixture.txt');
  const outsideConsult = join(root, 'project-external');
  const outsideConsultMarker = 'AgentDeck outside consult fixture';
  const outsideConsultFile = join(outsideConsult, 'external.txt');
  const linkedConsult = join(workspace, 'linked-consult');
  const deniedConsult = 'Run the refused consult fixture';
  const stageFile = 'staged target.txt';
  const writePrompt = 'Run the installed stage fixture';
  const deniedPrompt = 'Use the unassigned target';
  const deniedReadPrompt = 'Read the unassigned target';
  const linkedPrompt = 'Use the linked stage target';
  await mkdir(outsideConsult);
  await writeFile(outsideConsultFile, outsideConsultMarker);
  await symlink(outsideConsult, linkedConsult, process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(projectFile, `${fixtureReadMarker}\n`);
  await writeProfile(join(workspace, '.kimi-code', 'agents'), ['Read'], 'agentdeck-relay-consult');
  const fixtureCredential = 'sk-agentdeck-native-fixture-credential';
  const longReply = `${reply} ${fixtureCredential}\n${'a'.repeat(16_384)}`;
  const requests = [];
  const model = createServer((request, response) => {
    void replyAsFixtureModel(request, response, requests, projectFile, longReply, {
      prompt: writePrompt,
      operations: async payload => {
        if (hasFixtureMessage(payload, deniedPrompt)) return [{ name: 'Write', path: projectFile }];
        if (hasFixtureMessage(payload, deniedReadPrompt)) return [{ name: 'Read', path: projectFile }];
        const target = join(requestedWorkspace(payload), stageFile);
        if (hasFixtureMessage(payload, linkedPrompt) && !payload.messages.some(message => message.role === 'tool')) {
          await unlink(target);
          await link(projectFile, target);
        }
        return ['Read', 'Write', 'Edit'].map(name => ({ name, path: target }));
      },
    }, {
      prompt: deniedConsult,
      operations: payload => {
        if (hasFixtureMessage(payload, 'linked Read')) return [{ name: 'Read', path: join(linkedConsult, 'external.txt') }];
        if (hasFixtureMessage(payload, 'outside Grep')) return [{ name: 'Grep', path: outsideConsult,
          args: { pattern: outsideConsultMarker, output_mode: 'content' } }];
        if (hasFixtureMessage(payload, 'outside Glob')) return [{ name: 'Glob', path: outsideConsult,
          args: { pattern: '*.txt' } }];
        return [{ name: 'Read', path: outsideConsultFile }];
      },
    }).catch(() => response.destroy());
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => {
    model.closeAllConnections();
    return new Promise(resolve => model.close(resolve));
  });
  const workerEnv = { ...env, KIMI_BIN: command, KIMI_MODEL_NAME: 'fixture', KIMI_MODEL_API_KEY: 'fixture',
    KIMI_MODEL_PROVIDER_TYPE: 'openai', KIMI_MODEL_BASE_URL: `http://127.0.0.1:${model.address().port}/v1` };
  if (command.endsWith('.mjs')) {
    const prefix = join(root, 'npm prefix');
    const bin = process.platform === 'win32' ? prefix : join(prefix, 'bin');
    const scope = join(prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules', '@moonshot-ai');
    await mkdir(scope, { recursive: true });
    await mkdir(bin, { recursive: true });
    await symlink(dirname(dirname(await realpath(command))), join(scope, 'kimi-code'),
      process.platform === 'win32' ? 'junction' : 'dir');
    workerEnv.PATH = bin;
    delete workerEnv.Path;
    delete workerEnv.path;
    workerEnv.KIMI_BIN = undefined;
  }
  withEnvOverrides(t, workerEnv);
  const { installRuntime, launcherPath } = require('../../dist/runtime/install');
  const { release } = await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const runtime = join(env.AGENTDECK_HOME, 'runtime', 'releases', release, 'dist', 'runtime');
  const { RelayStartTool, RelayWriteStartTool } = require(join(runtime, 'relay', 'job-tools'));
  const { KimiRelayAdapter } = require(join(runtime, 'relay', 'providers', 'kimi'));
  const { DurableRelayJobs } = require(join(runtime, 'relay', 'durable-jobs'));
  const launcher = launcherPath(env.AGENTDECK_HOME);
  const jobs = new DurableRelayJobs();
  const start = new RelayStartTool('kimi', new KimiRelayAdapter(), jobs);
  const relayCli = (mode, jobId, cliEnv = workerEnv) => runCli(launcher, cliEnv, ['relay', mode, 'kimi', jobId, workspace]);
  const directory = id => join(workspace, '.worker-state', 'durable-jobs', 'runs', id);
  const state = id => readFile(join(directory(id), 'meta.json'), 'utf8').then(JSON.parse).catch(() => undefined);
  const active = new Set();
  const startJob = async input => {
    const { job_id: id } = await start.run({ working_directory: workspace, prompt: input, timeout_seconds: 30 });
    active.add(id);
    return id;
  };
  const finished = id => eventually(async () => {
    const job = await state(id);
    return job?.finished_at && job;
  });
  async function expectCleanup(id) {
    await assert.rejects(readFile(join(directory(id), 'stdout.log')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(directory(id), 'kimi-scratch')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(directory(id), 'kimi-private', 'agents', 'agentdeck-relay-consult.md')), { code: 'ENOENT' });
  }

  try {
    const request = `${prompt} at ${projectFile}\n`;
    const maxInputBytes = require('../../dist/shared/relay').maxRelayPromptBytes;
    const completed = await startJob(request + 'a'.repeat(maxInputBytes - Buffer.byteLength(request)));
    const completedJob = await finished(completed);
    active.delete(completed);
    assert.equal(completedJob.status, 'completed', await readFile(join(directory(completed), 'stderr.log'), 'utf8'));
    const result = relayCli('status', completed);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, 'completed');
    const savedAnswer = await jobs.readOutput(workspace, completed, 'kimi');
    assert.ok(savedAnswer.output.startsWith(`${reply} [redacted]\n`));
    assert.ok(!savedAnswer.output.includes(fixtureCredential));
    assert.equal(savedAnswer.output.length, 16_384);
    assert.equal(savedAnswer.output_truncated, true);
    assert.deepEqual(requests[0].tools.map(tool => tool.function.name).sort(), consultTools);
    assert.ok(hasFixtureMessage(requests[0], 'a'.repeat(1024)));
    assert.ok(requests.some(record => hasFixtureMessage(record, fixtureReadMarker)));
    await expectCleanup(completed);

    for (const attempt of ['outside Read', 'linked Read', 'outside Grep', 'outside Glob']) {
      const refused = await startJob(`${deniedConsult} ${attempt}`);
      const job = await finished(refused);
      active.delete(refused);
      assert.equal(job.status, 'failed');
      assert.match(await readFile(join(directory(refused), 'stderr.log'), 'utf8'), /outside the assigned Relay permissions/);
      assert.ok(!requests.some(record => hasFixtureMessage(record, deniedConsult) &&
        record.messages.some(message => message.role === 'tool')));
      await expectCleanup(refused);
    }

    const cancelled = await startJob(heldPrompt);
    await eventually(() => requests.find(record => hasFixtureMessage(record, heldPrompt)));
    assert.equal(relayCli('cancel', cancelled).status, 0);
    assert.equal((await finished(cancelled)).status, 'cancelled');
    active.delete(cancelled);
    await expectCleanup(cancelled);

    if (process.platform === 'win32') {
      await writeFile(join(workspace, stageFile), 'original');
      const startWrite = new RelayWriteStartTool('kimi', new KimiRelayAdapter(), jobs);
      async function submitWrite(input, key) {
        const { job_id: id, stage_id: stageId } = await startWrite.run({
          working_directory: workspace, prompt: input, allowed_files: [stageFile], idempotency_key: key,
          timeout_seconds: 30,
        });
        active.add(id);
        const job = await finished(id);
        active.delete(id);
        await expectCleanup(id);
        return { job, id, stageId };
      }
      const edit = await submitWrite(writePrompt, 'write');
      assert.equal(edit.job.status, 'completed', await readFile(join(directory(edit.id), 'stderr.log'), 'utf8'));
      assert.equal(await readFile(join(workspace, stageFile), 'utf8'), 'original');
      const stageCli = (mode, stageId) => runCli(launcher, env, ['relay', mode, workspace, stageId]);
      const summary = await eventually(() => {
        const response = stageCli('inspect-stage', edit.stageId);
        assert.equal(response.status, 0, response.stderr);
        const inspected = JSON.parse(response.stdout);
        return inspected.status === 'verified_stopped' && inspected;
      }, { attempts: 10 });
      assert.deepEqual(summary.updated, [stageFile]);
      const applied = stageCli('apply-stage', edit.stageId);
      assert.equal(applied.status, 0, applied.stderr || applied.stdout);
      assert.equal(await readFile(join(workspace, stageFile), 'utf8'), 'edited');
      const refused = await submitWrite(`${writePrompt}. ${deniedPrompt}`, 'denied');
      assert.equal(refused.job.status, 'failed');
      assert.match(await readFile(join(directory(refused.id), 'stderr.log'), 'utf8'), /outside the assigned Relay permissions/);
      const abandoned = stageCli('abandon-stage', refused.stageId);
      assert.equal(abandoned.status, 0, abandoned.stderr || abandoned.stdout);
      assert.equal(await readFile(projectFile, 'utf8'), `${fixtureReadMarker}\n`);
      const readRefused = await submitWrite(`${writePrompt}. ${deniedReadPrompt}`, 'denied-read');
      assert.equal(readRefused.job.status, 'failed');
      assert.match(await readFile(join(directory(readRefused.id), 'stderr.log'), 'utf8'), /outside the assigned Relay permissions/);
      assert.equal(stageCli('abandon-stage', readRefused.stageId).status, 0);
      const linked = await submitWrite(`${writePrompt}. ${linkedPrompt}`, 'linked');
      assert.equal(linked.job.status, 'failed');
      assert.match(await readFile(join(directory(linked.id), 'stderr.log'), 'utf8'), /unshared Relay staged file/);
      assert.equal(await readFile(projectFile, 'utf8'), `${fixtureReadMarker}\n`);

      const interruptedInput = `${heldPrompt}. Simulate a runner loss.`;
      const interrupted = await startJob(interruptedInput);
      const running = await eventually(async () => {
        const job = await state(interrupted);
        return job?.status === 'running' && requests.some(record => hasFixtureMessage(record, interruptedInput)) && job;
      });
      process.kill(running.runner.pid);
      const recovered = await eventually(() => {
        const attempt = relayCli('recover', interrupted, env);
        if (attempt.status === 0) return JSON.parse(attempt.stdout);
        assert.equal(attempt.status, 1, attempt.stderr);
        assert.equal(JSON.parse(attempt.stdout).outcome, 'blocked');
      });
      assert.equal(recovered.outcome, 'recovered');
      active.delete(interrupted);
      assert.equal((await state(interrupted)).status, 'runner_lost');
      await expectCleanup(interrupted);
    }
  } finally {
    for (const id of active) {
      relayCli('cancel', id);
      await finished(id).catch(() => undefined);
    }
  }
});

test('native Kimi uses a synthetic access token without a refresh credential in the worker home', { timeout: 30_000 }, async t => {
  const command = process.env.AGENTDECK_TEST_KIMI;
  assert.ok(command && isAbsolute(command), 'Set AGENTDECK_TEST_KIMI to an absolute Kimi Code path.');
  const { root, env } = await createTempHomes(t, 'AgentDeck Kimi access token ');
  const credentials = join(env.KIMI_CODE_HOME, 'credentials');
  const source = join(credentials, 'kimi-code.json');
  const workerHome = join(root, 'worker-home');
  const scratch = join(root, 'worker-scratch');
  await Promise.all([mkdir(credentials, { recursive: true }), writeProfile(join(workerHome, 'agents'), consultTools), mkdir(scratch)]);
  const accessToken = 'fixture-access-token';
  const rejectedToken = 'fixture-rejected-access-token';
  const refreshToken = 'fixture-refresh-token';
  const original = JSON.stringify({
    access_token: accessToken, refresh_token: refreshToken,
    expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'Bearer',
  });
  await writeFile(source, original, { mode: 0o600 });

  const requests = [];
  const authorization = [];
  const oauthRequests = [];
  const model = createServer((request, response) => {
    if (request.url?.startsWith('/api/oauth/')) {
      oauthRequests.push(request.url);
      response.writeHead(400).end();
    } else if (request.method === 'POST' && request.url === '/coding/v1/chat/completions') {
      authorization.push(request.headers.authorization);
      if (request.headers.authorization === `Bearer ${rejectedToken}`) {
        request.resume();
        response.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          error: { message: 'Fixture access token rejected', type: 'authentication_error' },
        }));
        return;
      }
      void replyAsFixtureModel(request, response, requests, join(scratch, 'unused')).catch(() => response.destroy());
    } else {
      response.writeHead(404).end();
    }
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => {
    model.closeAllConnections();
    return new Promise(resolve => model.close(resolve));
  });
  const origin = `http://127.0.0.1:${model.address().port}`;
  const { access_token: credential } = JSON.parse(await readFile(source, 'utf8'));
  const childEnv = {
    PATH: env.PATH, SystemRoot: env.SystemRoot,
    HOME: workerHome, USERPROFILE: workerHome, TEMP: workerHome, TMP: workerHome, TMPDIR: workerHome,
    APPDATA: join(workerHome, 'app-data'), LOCALAPPDATA: join(workerHome, 'local-app-data'),
    XDG_CONFIG_HOME: join(workerHome, 'xdg'), XDG_DATA_HOME: join(workerHome, 'xdg-data'),
    KIMI_CODE_HOME: workerHome, KIMI_DISABLE_TELEMETRY: '1',
    KIMI_CODE_OAUTH_HOST: origin,
    KIMI_MODEL_NAME: 'fixture', KIMI_MODEL_API_KEY: credential,
    KIMI_MODEL_PROVIDER_TYPE: 'kimi', KIMI_MODEL_BASE_URL: `${origin}/coding/v1`,
  };
  const { KimiKap } = require('../../dist/runtime/relay/providers/kimi-kap');
  const useNode = command.endsWith('.mjs');
  const consult = environment => new KimiKap().consult(useNode ? process.execPath : command, useNode ? [command] : [],
    scratch, environment, profile, 'Return a reply using the local fixture model.', {
      tools: consultTools, approve: async () => false,
    });
  await assert.rejects(consult(childEnv), /Kimi did not load the required Relay file permissions/);
  assert.deepEqual(authorization, []);
  await writeAskRules(workerHome, consultTools);
  const answer = await consult(childEnv);
  assert.equal(answer, reply);
  assert.deepEqual(authorization, [`Bearer ${accessToken}`]);
  await assert.rejects(consult({ ...childEnv, KIMI_MODEL_API_KEY: rejectedToken }),
    /Kimi did not complete the Relay consultation/);
  assert.ok(authorization.slice(1).length > 0);
  assert.ok(authorization.slice(1).every(header => header === `Bearer ${rejectedToken}`));
  assert.deepEqual(oauthRequests, []);
  assert.equal(requests.length, 1);
  assert.ok(requests.every(request => !JSON.stringify(request).includes(refreshToken)));
  assert.equal(await readFile(source, 'utf8'), original);
  await assert.rejects(readFile(join(workerHome, 'credentials', 'kimi-code.json')), { code: 'ENOENT' });
});

async function writeAskRules(home, tools) {
  const rules = tools.map(name => `[[permission.rules]]\ndecision = "ask"\npattern = "${name}"\n`).join('\n');
  await writeFile(join(home, 'config.toml'), rules);
}

async function writeProfile(directory, tools, name = profile) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${name}.md`), [
    '---', `name: ${name}`, 'description: AgentDeck read-only consultation fixture',
    `tools: [${tools.join(', ')}]`, 'subagents: []', '---',
    'Use the available read tools to answer the question.',
  ].join('\n'));
}

function abortedWhenChildStops(stopped) {
  const abort = new AbortController();
  void stopped.then(() => abort.abort(new Error('Kimi exited before publishing its startup banner.')));
  return abort.signal;
}

async function requestKap(origin, token, path, body, signal) {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  // KAP can return an application error in an HTTP 200 response.
  return { ...await response.json().catch(() => undefined), status: response.status };
}

function hasFixtureMessage(record, text) {
  return JSON.stringify(record.messages).includes(JSON.stringify(text).slice(1, -1));
}

function requestedWorkspace(payload) {
  const prefix = 'Requested workspace: ';
  const text = payload.messages.filter(message => message.role === 'user').flatMap(message => message.content)
    .map(content => typeof content === 'string' ? content : content.text)
    .find(content => content?.startsWith(prefix));
  assert.ok(text);
  return text.slice(prefix.length).split('\n', 1)[0];
}

async function replyAsFixtureModel(request, response, requests, projectFile, answer = reply, ...scenarios) {
  let input = '';
  for await (const chunk of request) input += chunk;
  const payload = JSON.parse(input);
  requests.push(payload);
  if (hasFixtureMessage(payload, heldPrompt)) return;
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const readRequested = hasFixtureMessage(payload, prompt) && !payload.messages.some(message => message.role === 'tool');
  const toolsRun = payload.messages.filter(message => message.role === 'tool').length;
  const scenario = scenarios.find(({ prompt }) => hasFixtureMessage(payload, prompt));
  const operation = scenario && (scenario.operations ? await scenario.operations(payload) :
    scenario.paths.map(path => ({ name: 'Write', path })))[toolsRun];
  const name = operation?.name ?? 'Read';
  const path = operation?.path ?? projectFile;
  const argumentsForTool = name === 'Edit' ? { path, old_string: 'changed', new_string: 'edited' } :
    name === 'Write' ? { path, content: 'changed' } : { path };
  const tool = { name, arguments: JSON.stringify({ ...argumentsForTool, ...operation?.args }) };
  const toolCall = { index: 0, id: `fixture_tool_${toolsRun}`, type: 'function',
    function: tool };
  const chunks = readRequested || operation
    ? [[{ role: 'assistant', tool_calls: [toolCall] }, null], [{}, 'tool_calls']]
    : [[{ role: 'assistant', content: answer }, null], [{}, 'stop']];
  for (const [delta, finish_reason] of chunks) {
    const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta, finish_reason }] };
    response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  response.end('data: [DONE]\n\n');
}
