const assert = require('node:assert/strict');
const files = require('node:fs/promises');
const { mkdir, open, realpath, rename, writeFile } = files;
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { installRuntime, launcherPath } = require('../dist/runtime/install');
const { FileReplacedError } = require('../dist/runtime/files');
const { RelayConsultTool } = require('../dist/runtime/relay/consult');
const { readOwnedRun } = require('../dist/runtime/relay/run-record');
const { RelayStatusTool } = require('../dist/runtime/relay/status');
const { CrewStageTool } = require('../dist/runtime/relay/stage-tools');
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
  const first = { id: 'a'.repeat(16), agent: 'antigravity', owner: 'agentdeck-relay-v1', status: 'running',
    created_at: now, requested_overrides: { model: 'sk-fixture-secret-token', reasoningEffort: 'high', token: 'private' } };
  const second = { ...first, id: 'b'.repeat(16), requested_overrides: { model: 'C:/private/model', reasoningEffort: 'unknown' } };
  const wrongProvider = { ...first, id: 'c'.repeat(16), agent: 'codex' };
  const old = { ...first, id: 'd'.repeat(16), agent: 'agy', owner: undefined, status: 'completed', created_at: now - 8 * 86400_000 };
  await fixtureJob(env.FLEET_DIR, workspace, first);
  await fixtureJob(env.FLEET_DIR, other, second);
  await fixtureJob(env.FLEET_DIR, workspace, wrongProvider);
  await fixtureJob(env.FLEET_DIR, workspace, old);

  const status = new RelayStatusTool('agy', new FleetJobReader(env.FLEET_DIR), () => workspace);
  const list = await status.run();
  assert.equal(list.provider, 'antigravity');
  assert.deepEqual(list.jobs.map(job => job.jobId), [first.id]);
  assert.deepEqual(list.jobs[0].requestedOverrides, { reasoningEffort: 'high' });
  const otherJob = await status.run({ working_directory: other, job_id: second.id });
  assert.equal(otherJob.jobId, second.id);
  assert.equal(otherJob.requestedOverrides, undefined);
  const saved = await status.run({ job_id: old.id });
  assert.equal(saved.status, 'completed');
  assert.equal(saved.workdirLabel, 'First workspace');
  assert.equal(saved.requestedOverrides, undefined);
  assert.doesNotMatch(JSON.stringify(saved), /fixture-private-prompt|durableRunDir|workdir":/);
  await assert.rejects(status.run({ job_id: second.id }), /No published Relay job/);
  await assert.rejects(status.run({ job_id: wrongProvider.id }), /No published Relay job/);
  await assert.rejects(status.run({ job_id: '../not-a-job' }), /16 lowercase hexadecimal/);
  await assert.rejects(status.run({ working_directory: 'relative' }), /absolute local directory/);
});

test('Relay status and consults retry bounded metadata contention without hiding permanent errors', async t => {
  const { root, env } = await createTempHomes(t);
  const workspace = await realpath(root);
  const job = { id: 'a'.repeat(16), agent: 'claude', owner: 'agentdeck-relay-v1', status: 'running', created_at: Date.now() };
  await fixtureJob(env.FLEET_DIR, workspace, job);
  const meta = join(workspace, '.worker-state', 'durable-jobs', 'runs', job.id, 'meta.json');
  const revision = meta + '.replacement';
  await writeFile(revision, JSON.stringify({ ...job, status: 'completed', finished_at: Date.now() }));
  const transient = code => process.platform === 'win32'
    ? Object.assign(new Error('Fixture busy metadata'), { code })
    : new FileReplacedError('Fixture replaced metadata during open');
  let failures = [transient('EPERM'), transient('EACCES')];
  let attempts = 0;
  let replaceOnOpen = true;
  t.mock.method(files, 'open', async (path, ...args) => {
    if (path === meta) {
      attempts++;
      if (failures.length) throw failures.shift();
      if (replaceOnOpen) {
        replaceOnOpen = false;
        await rename(revision, meta);
      }
    }
    return open(path, ...args);
  });
  const tool = new RelayStatusTool('claude', new FleetJobReader(env.FLEET_DIR), () => workspace);
  const start = { definition: {}, run: async () => ({ job_id: job.id }) };
  const consult = new RelayConsultTool('claude', start, tool, () => workspace);
  const receipt = await consult.run({}, new AbortController().signal);
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.job_id, job.id);
  assert.equal(attempts, 4);

  const read = () => readOwnedRun(dirname(meta), job.id, 'claude');
  attempts = 0;
  failures = [transient('EBUSY'), transient('EPERM'), transient('EACCES')];
  assert.equal((await read()).status, 'completed');
  assert.equal(attempts, 4);
  attempts = 0;
  failures = Array(4).fill(transient('EBUSY'));
  await assert.rejects(read, /Fixture/);
  assert.equal(attempts, 4);
  attempts = 0;
  failures = [Object.assign(new Error('Fixture permanent read failure'), { code: 'EIO' })];
  await assert.rejects(read, { code: 'EIO' });
  assert.equal(attempts, 1);
});

test('stage tool handlers validate scope and refuse worker mutations before reaching the runtime', async () => {
  const stageId = 'a'.repeat(16);
  const jobId = 'b'.repeat(16);
  const selected = { stage_id: stageId, working_directory: '/fixture' };
  const calls = [];
  const stageMethods = Object.fromEntries(['list', 'inspect', 'apply', 'abandon', 'recover'].map(name =>
    [name, async (...args) => { calls.push([name, ...args]); return { status: name }; }]));
  const jobRecovery = { async run(args) { calls.push(['worker recovery', args]); return { outcome: 'unchanged' }; } };
  const driver = name => new CrewStageTool(name, stageMethods, jobRecovery, () => '/default', {});

  assert.deepEqual(await driver('status').run(), { status: 'list' });
  assert.deepEqual(await driver('status').run(selected), { status: 'inspect' });
  await assert.rejects(driver('apply').run({ ...selected, delete_files: [4] }), /Invalid Relay deletion paths/);
  await assert.rejects(driver('apply').run({ ...selected, delete_files: ['owned.txt', 'owned.txt'] }), /Invalid Relay deletion paths/);
  await assert.rejects(driver('apply').run({ ...selected, review_revision: 'stale' }), /Invalid Relay stage review revision/);
  await assert.rejects(driver('apply').run({ working_directory: '/fixture' }), /stage ID is required/);
  await driver('apply').run({ ...selected, delete_files: ['owned.txt'] });
  await driver('abandon').run(selected);
  await driver('recover').run(selected);
  await driver('recover').run({ job_id: jobId });
  await assert.rejects(driver('recover').run({ ...selected, job_id: jobId }), /only one Relay stage or job ID/);
  for (const name of ['apply', 'abandon', 'recover']) {
    const worker = new CrewStageTool(name, stageMethods, jobRecovery, () => '/fixture', { AGENTDECK_RELAY_JOB_ID: jobId });
    await assert.rejects(worker.run(selected), /Relay workers cannot/);
  }
  assert.deepEqual(calls, [
    ['list', '/default'], ['inspect', '/fixture', stageId], ['apply', '/fixture', stageId, ['owned.txt'], undefined],
    ['abandon', '/fixture', stageId], ['recover', '/fixture', stageId],
    ['worker recovery', { job_id: jobId, working_directory: '/default' }],
  ]);
});

test('the installed launcher negotiates stdio and advertises the status tool for each Relay route', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck Relay launcher ');
  env.CODEX_BIN = join(root, 'unavailable-codex-sandbox');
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
      [`ask_${route}_start`, `ask_${route}_job_cancel`, `ask_${route}`] : [];
    if (route === 'codex' && process.platform === 'win32') execution.push('ask_codex_write_start', 'ask_codex_write');
    assert.deepEqual(listed.result.tools.map(tool => tool.name),
      [`ask_${route}_job_status`, 'crew_job_status', 'crew_job_apply', 'crew_job_abandon', 'crew_job_recover', ...execution]);
    assert.equal(listed.result.tools[0].annotations.readOnlyHint, true);
    assert.equal(listed.result.tools.find(tool => tool.name === 'crew_job_apply').annotations.destructiveHint, true);
    assert.deepEqual(unexpected, []);
  }
  const kimiConfigured = runCli(launcher, { ...env, KIMI_MODEL_NAME: 'fixture', KIMI_MODEL_API_KEY: 'fixture' },
    ['mcp', 'kimi'], { input: handshake });
  assert.equal(kimiConfigured.status, 0, kimiConfigured.stderr);
  const kimiTools = kimiConfigured.stdout.trim().split('\n').map(line => JSON.parse(line)).find(reply => reply.id === 2);
  const kimiWrites = process.platform === 'win32' ? ['ask_kimi_write_start', 'ask_kimi_write'] : [];
  assert.deepEqual(kimiTools.result.tools.map(tool => tool.name), ['ask_kimi_job_status', 'crew_job_status', 'crew_job_apply',
    'crew_job_abandon', 'crew_job_recover', 'ask_kimi_start', 'ask_kimi_job_cancel', 'ask_kimi', ...kimiWrites]);
  const escaped = length => JSON.stringify(request(length, 'ping', { _meta: { fixture: '\u0001'.repeat(length) } }));
  const framesInput = ['{invalid}', '', '\t  ', escaped(200_000), escaped(220_000), JSON.stringify(request(3, 'ping'))].join('\n');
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

test('Relay stdio discovers provider tools, handles write-probe errors, and reserves noncancellable request IDs', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck Relay tool registry ');
  const fixture = join(root, 'provider-tool.cjs');
  const relay = join(__dirname, '..', 'dist', 'runtime', 'relay');
  await writeFile(fixture, [
    'const { setTimeout } = require("node:timers/promises");',
    `const { RelayAdapterRegistry } = require(${JSON.stringify(join(relay, 'providers', 'registry.js'))});`,
    `const { runRelayStdio } = require(${JSON.stringify(join(relay, 'stdio.js'))});`,
    'const tool = { definition: { name: "fixture_report", description: "Report fixture data", inputSchema: {} },',
    '  async run(_input, signal) { await setTimeout(25, undefined, { signal }); return { reported: true }; } };',
    'const adapter = { provider: "codex", reasoningEfforts: [], extraTools: () => [tool] };',
    'const claude = { provider: "claude", reasoningEfforts: [],',
    '  prepareWrite() { throw new Error("Uncalled"); },',
    '  async supportsWrite() { throw new Error("Fixture write probe failed"); } };',
    'const supervisor = { supportsStagedWrites: true };',
    'runRelayStdio(process.argv[2], new RelayAdapterRegistry([adapter, claude]), supervisor)',
    '  .catch(error => { console.error(error); process.exitCode = 1; });',
  ].join('\n'));
  const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
  const handshake = [
    request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }),
    request(undefined, 'notifications/initialized'),
    request(2, 'tools/list'),
  ];
  function run(route, ...requests) {
    const input = [...handshake, ...requests].map(message => JSON.stringify(message)).join('\n') + '\n';
    const result = runCli(fixture, env, [route], { cwd: root, input });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split('\n').map(line => JSON.parse(line));
  }
  const replies = run('codex',
    request(3, 'tools/call', { name: 'fixture_report', arguments: {} }),
    request(3, 'ping'),
    request(undefined, 'notifications/cancelled', { requestId: 3 }));
  assert.ok(replies.find(reply => reply.id === 2).result.tools.some(tool => tool.name === 'fixture_report'));
  assert.equal(replies.find(reply => reply.id === null).error.code, -32600);
  assert.deepEqual(JSON.parse(replies.find(reply => reply.id === 3).result.content[0].text), { reported: true });
  const claudeTools = run('claude').find(reply => reply.id === 2).result.tools.map(tool => tool.name);
  assert.ok(claudeTools.includes('ask_claude_start'));
  assert.ok(claudeTools.includes('ask_claude'));
  assert.ok(!claudeTools.includes('ask_claude_write_start'));
  assert.ok(!claudeTools.includes('ask_claude_write'));
  assert.ok(!claudeTools.includes('fixture_report'));
});
