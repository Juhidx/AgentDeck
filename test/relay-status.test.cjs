const assert = require('node:assert/strict');
const files = require('node:fs/promises');
const { mkdir, open, realpath, rename, writeFile } = files;
const { join } = require('node:path');
const { test } = require('node:test');
const { installRuntime, launcherPath } = require('../dist/runtime/install');
const { RelayStatusTool } = require('../dist/runtime/relay/status');
const { FleetJobReader } = require('../dist/runtime/sources/fleet');
const { version } = require('../package.json');
const { createTempHomes, runCli } = require('./helpers/fixture.cjs');

async function fixtureJob(fleet, workspace, job) {
  const jobs = join(fleet, 'jobs');
  const run = join(workspace, '.worker-state', 'durable-jobs', 'runs', job.id);
  await Promise.all([mkdir(jobs, { recursive: true }), mkdir(run, { recursive: true })]);
  await writeFile(join(run, 'meta.json'), JSON.stringify({ ...job, prompt: 'fixture-private-prompt' }));
  await writeFile(join(jobs, `${job.id}.json`), JSON.stringify({ jobId: job.id, workdir: workspace, durableRunDir: run }));
}

test('Relay status reads are restricted to the requested workspace and provider', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck Relay status ');
  const workspace = join(root, 'First workspace');
  const other = join(root, 'Second workspace');
  const now = Date.now();
  const first = { id: 'a'.repeat(16), agent: 'agy', status: 'running', created_at: now };
  const second = { ...first, id: 'b'.repeat(16) };
  const wrongProvider = { ...first, id: 'c'.repeat(16), agent: 'codex' };
  const old = { ...first, id: 'd'.repeat(16), status: 'completed', created_at: now - 8 * 86400_000 };
  await fixtureJob(env.FLEET_DIR, workspace, first);
  await fixtureJob(env.FLEET_DIR, other, second);
  await fixtureJob(env.FLEET_DIR, workspace, wrongProvider);
  await fixtureJob(env.FLEET_DIR, workspace, old);

  const status = new RelayStatusTool('agy', new FleetJobReader(env.FLEET_DIR), () => workspace);
  const list = await status.run();
  assert.equal(list.provider, 'antigravity');
  assert.deepEqual(list.jobs.map(job => job.jobId), [first.id]);
  assert.equal((await status.run({ working_directory: other, job_id: second.id })).jobId, second.id);
  const saved = await status.run({ job_id: old.id });
  assert.equal(saved.status, 'completed');
  assert.equal(saved.workdirLabel, 'First workspace');
  assert.doesNotMatch(JSON.stringify(saved), /fixture-private-prompt|durableRunDir|workdir":/);
  await assert.rejects(status.run({ job_id: second.id }), /No published Relay job/);
  await assert.rejects(status.run({ job_id: wrongProvider.id }), /No published Relay job/);
  await assert.rejects(status.run({ job_id: '../not-a-job' }), /16 lowercase hexadecimal/);
  await assert.rejects(status.run({ working_directory: 'relative' }), /absolute local directory/);
});

test('Relay status retries a metadata revision replaced between listing and opening', async t => {
  const { root, env } = await createTempHomes(t);
  const workspace = await realpath(root);
  const job = { id: 'a'.repeat(16), agent: 'claude', status: 'running', created_at: Date.now() };
  await fixtureJob(env.FLEET_DIR, workspace, job);
  const meta = join(workspace, '.worker-state', 'durable-jobs', 'runs', job.id, 'meta.json');
  const revision = meta + '.replacement';
  await writeFile(revision, JSON.stringify({ ...job, status: 'completed', finished_at: Date.now() }));
  let replaced = false;
  t.mock.method(files, 'open', async (path, ...args) => {
    if (path === meta && !replaced) {
      replaced = true;
      await rename(revision, meta);
    }
    return open(path, ...args);
  });
  const tool = new RelayStatusTool('claude', new FleetJobReader(env.FLEET_DIR), () => workspace);
  assert.equal((await tool.run({ job_id: job.id })).status, 'completed');
  assert.equal(replaced, true);
});

test('the installed launcher negotiates stdio and advertises the status tool for each Relay route', async t => {
  const { env } = await createTempHomes(t, 'AgentDeck Relay launcher ');
  await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const launcher = launcherPath(env.AGENTDECK_HOME);
  const status = runCli(launcher, env, ['relay', 'status', 'kimi'], { cwd: env.USERPROFILE });
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout), { provider: 'kimi', jobs: [] });
  const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
  const handshake = [
    request('early', 'tools/list'),
    request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }),
    request(undefined, 'notifications/initialized'),
    request(2, 'tools/list'),
  ].map(message => JSON.stringify(message)).join('\r\n') + '\r\n';
  for (const route of ['codex', 'claude', 'agy', 'copilot', 'kimi']) {
    const result = runCli(launcher, env, ['mcp', route], { input: handshake });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const [early, initialized, listed, ...unexpected] = result.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(early.id, 'early');
    assert.equal(early.error.code, -32002);
    assert.deepEqual(initialized.result, {
      protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'agentdeck-relay', version },
    });
    assert.equal(listed.id, 2);
    const execution = ['codex', 'claude', 'copilot'].includes(route) ?
      [`ask_${route}_start`, `ask_${route}_job_cancel`, `ask_${route}`, 'crew_job_recover'] : [];
    assert.deepEqual(listed.result.tools.map(tool => tool.name), [`ask_${route}_job_status`, ...execution]);
    assert.equal(listed.result.tools[0].annotations.readOnlyHint, true);
    assert.deepEqual(unexpected, []);
  }
  const escaped = length => JSON.stringify(request(length, 'ping', { _meta: { fixture: '\u0001'.repeat(length) } }));
  const framesInput = ['{invalid}', escaped(200_000), escaped(220_000), JSON.stringify(request(3, 'ping')), ''].join('\n');
  const result = runCli(launcher, env, ['mcp', 'codex'], { input: framesInput });
  assert.equal(result.status, 0, result.stderr);
  const frames = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(frames.map(frame => [frame.id, frame.error?.code]),
    [[null, -32700], [200_000, undefined], [null, -32700], [3, undefined]]);
  assert.match(frames[2].error.message, /exceeds the supported size/);

  const ids = Array.from({ length: 64 }, (_, index) => index);
  const pipeline = ids.map(id => JSON.stringify(request(id, 'ping'))).join('\n') + '\n';
  const pipelined = runCli(launcher, env, ['mcp', 'codex'], { input: pipeline });
  assert.equal(pipelined.status, 0, pipelined.stderr);
  const replies = pipelined.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies, ids.map(id => ({ jsonrpc: '2.0', id, result: {} })));
});
