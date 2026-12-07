const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, readFile, realpath, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { isAbsolute, join } = require('node:path');
const { test } = require('node:test');
const { installRuntime } = require('../../dist/runtime/install');
const { DurableRelayJobs } = require('../../dist/runtime/relay/durable-jobs');
const { RelayWriteStartTool } = require('../../dist/runtime/relay/job-tools');
const { CodexRelayAdapter } = require('../../dist/runtime/relay/providers/codex');
const { StagedRelayWorkspaces } = require('../../dist/runtime/relay/staged-workspaces');
const { createTempHomes, eventually } = require('../helpers/fixture.cjs');

const binary = process.env.AGENTDECK_TEST_CODEX;
const prompt = 'Read the AgentDeck native Codex fixture.';
const reply = 'Fixture Codex answer';
const model = 'gpt-5.4';

test('native Codex Relay runs a read-only consultation with isolated configuration', {
  skip: !binary && 'Set AGENTDECK_TEST_CODEX to the absolute standalone CLI path.',
  timeout: 40_000,
}, async t => {
  assert.ok(isAbsolute(binary));
  const { root, env } = await createTempHomes(t, 'AgentDeck native Codex ');
  const workspace = join(root, 'workspace');
  const projectConfig = join(workspace, '.codex');
  const temp = join(root, 'runtime-temp');
  const userRules = join(env.CODEX_HOME, 'rules');
  await Promise.all([mkdir(projectConfig, { recursive: true }), mkdir(userRules, { recursive: true }), mkdir(temp)]);
  await writeFile(join(env.CODEX_HOME, 'config.toml'), 'fixture_user_setting = "must be ignored"\n');
  await writeFile(join(projectConfig, 'config.toml'), 'fixture_project_setting = "must be ignored"\n');
  await writeFile(join(userRules, 'fixture.rules'), 'this is intentionally invalid Starlark\n');
  const target = join(workspace, 'target.txt');
  await writeFile(target, 'original');
  const calls = process.platform === 'win32' ? [writeCommand(target)] : [];
  const { requests, endpoint } = await startModel(t, calls);
  const adapter = new CodexRelayAdapter(async () => binary);
  const command = withFixtureModel(await adapter.prepare({ model, reasoningEffort: 'low' }, workspace), endpoint);
  const child = spawn(command.executable, command.args, {
    cwd: workspace, windowsHide: true, timeout: 25_000,
    env: nativeEnvironment(root, env, temp),
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  const stopped = once(child, 'close');
  child.stdin.end(prompt);
  const [exit] = await stopped;
  assert.equal(exit, 0, stderr || stdout);
  assert.equal(stdout.trim(), reply);
  assert.equal(requests.length, calls.length + 1);
  assert.equal(requests[0].model, model);
  assert.equal(requests[0].reasoning?.effort, 'low');
  assert.ok(JSON.stringify(requests[0].input).includes(prompt));
  assert.equal(await readFile(target, 'utf8'), 'original');
  assert.doesNotMatch(stderr, /fixture\.rules/i);
  if (calls.length) assert.match(commandOutput(requests, 1), /blocked|denied|sandbox/i);
});

test('native Windows Codex changes the staged copy and refuses outside writes', {
  skip: !binary || process.platform !== 'win32',
  timeout: 60_000,
}, async t => {
  assert.ok(isAbsolute(binary));
  const { root, env } = await createTempHomes(t, 'AgentDeck native Codex stage ');
  const workspace = join(await realpath(root), 'project');
  const temp = join(root, 'runtime-temp');
  await Promise.all([mkdir(workspace), mkdir(temp), mkdir(env.CODEX_HOME)]);
  const target = join(workspace, 'target.txt');
  const tempFile = join(temp, 'outside.txt');
  await Promise.all([writeFile(target, 'original'), writeFile(tempFile, 'untouched')]);

  const calls = [writeCommand('target.txt'), writeCommand(target), writeCommand(tempFile)];
  const { requests, endpoint } = await startModel(t, calls);
  const childEnv = nativeEnvironment(root, env, temp);
  const adapter = new CodexRelayAdapter(async () => binary);
  const writeAdapter = {
    provider: adapter.provider,
    reasoningEfforts: adapter.reasoningEfforts,
    prepareWrite: async overrides => withFixtureModel(await adapter.prepareWrite(overrides), endpoint),
  };
  await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const jobs = new DurableRelayJobs(env.AGENTDECK_HOME, env.FLEET_DIR, childEnv);
  const start = new RelayWriteStartTool('codex', writeAdapter, jobs, childEnv);
  const { job_id: jobId, stage_id: stageId } = await start.run({
    working_directory: workspace, allowed_files: ['target.txt'], prompt, model, timeout_seconds: 30,
  });
  const run = join(workspace, '.worker-state', 'durable-jobs', 'runs', jobId);
  const finished = await eventually(async () => {
    const metadata = JSON.parse(await readFile(join(run, 'meta.json'), 'utf8'));
    return metadata.finished_at && metadata;
  }, { attempts: 500 });
  assert.equal(finished.status, 'completed', await readFile(join(run, 'stderr.log'), 'utf8'));
  assert.equal(finished.stage_id, stageId);
  assert.equal(requests.length, calls.length + 1);
  assert.ok(JSON.stringify(requests[0].input).includes('Allowed files: [\\"target.txt\\"]'));
  assert.equal((await jobs.readOutput(workspace, jobId, 'codex')).output, reply);
  assert.equal(await readFile(target, 'utf8'), 'original');
  assert.equal(await readFile(tempFile, 'utf8'), 'untouched');
  for (const turn of [2, 3]) {
    assert.match(commandOutput(requests, turn), /UnauthorizedAccessException|blocked by policy|access is denied/i);
  }

  const stages = new StagedRelayWorkspaces();
  const snapshot = await eventually(async () => {
    const review = await stages.reviewFile(workspace, stageId, jobId, 'target.txt');
    return ['runner_exit_unverified', 'runner_lock_held'].includes(review.reason) ? undefined : review;
  });
  assert.equal(snapshot.status, 'available', commandOutput(requests, 1));
  assert.equal(snapshot.before, 'original');
  assert.equal(snapshot.after.trim(), 'changed');
  assert.equal(await readFile(target, 'utf8'), 'original');

  const reviewed = await stages.inspect(workspace, stageId, jobId);
  assert.equal(reviewed.status, 'verified_stopped');
  assert.deepEqual(reviewed.updated, ['target.txt']);
  const applied = await stages.apply(workspace, stageId, [], { jobId, reviewRevision: reviewed.review_revision });
  assert.equal(applied.status, 'applied');
  assert.equal(await readFile(target, 'utf8'), snapshot.after);
});

function nativeEnvironment(root, env, temp) {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
    HOME: root, USERPROFILE: root, APPDATA: env.APPDATA, LOCALAPPDATA: env.LOCALAPPDATA,
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: join(root, 'xdg-data'),
    XDG_CACHE_HOME: join(root, 'xdg-cache'), TMPDIR: temp, TMP: temp, TEMP: temp,
    CODEX_HOME: env.CODEX_HOME, OPENAI_API_KEY: 'agentdeck-fixture-key',
  };
}

function withFixtureModel(command, endpoint) {
  const provider = `model_providers.fixture={name="Fixture",base_url=${JSON.stringify(endpoint)},` +
    'env_key="OPENAI_API_KEY",wire_api="responses",supports_websockets=false}';
  return { ...command, args: [...command.args.slice(0, -1), '-c', 'model_provider="fixture"', '-c', provider,
    '-c', 'analytics.enabled=false', '-'] };
}

function writeCommand(path) {
  return `Set-Content -LiteralPath '${path.replaceAll("'", "''")}' -Value 'changed'`;
}

function commandOutput(requests, turn) {
  return JSON.stringify(requests.at(-1).input.find(item =>
    item.type === 'function_call_output' && item.call_id === `call_fixture_${turn}`));
}

async function startModel(t, calls) {
  const requests = [];
  const server = createServer((request, response) => {
    void replyModel(request, response, requests, calls).catch(() => response.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { requests, endpoint: `http://127.0.0.1:${server.address().port}/v1` };
}

async function replyModel(request, response, requests, calls) {
  if (request.method !== 'POST' || request.url !== '/v1/responses' ||
      request.headers.authorization !== 'Bearer agentdeck-fixture-key') {
    response.writeHead(404).end();
    return;
  }
  let body = '';
  for await (const chunk of request) body += chunk;
  const turn = requests.push(JSON.parse(body));
  const command = calls[turn - 1];
  const item = command ? { type: 'function_call', id: `fc_fixture_${turn}`, call_id: `call_fixture_${turn}`, name: 'exec_command',
    arguments: JSON.stringify({ cmd: command, login: false }), status: 'completed' } :
    { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: reply, annotations: [] }] };
  const envelope = { id: `resp_${turn}`, object: 'response', status: 'completed', output: [item] };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('response.created', { response: { ...envelope, status: 'in_progress', output: [] } });
  const inProgress = command ? { ...item, arguments: '', status: 'in_progress' } :
    { ...item, status: 'in_progress', content: [] };
  send('response.output_item.added', { output_index: 0, item: inProgress });
  send('response.output_item.done', { output_index: 0, item });
  send('response.completed', { response: envelope });
  response.end();
}
