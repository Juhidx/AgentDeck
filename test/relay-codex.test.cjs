const assert = require('node:assert/strict');
const { mkdir, readFile, readdir, realpath, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { installRuntime } = require('../dist/runtime/install');
const { RelayCancelTool, RelayStartTool } = require('../dist/runtime/relay/job-tools');
const { CodexRelayAdapter } = require('../dist/runtime/relay/provider-adapters');
const { DurableRelayJobs } = require('../dist/runtime/relay/durable-jobs');
const { RelayStatusTool } = require('../dist/runtime/relay/status');
const { FleetJobReader } = require('../dist/runtime/sources/fleet');
const { createTempHomes, eventually, runCli, withEnvOverrides } = require('./helpers/fixture.cjs');

test('Codex Relay validates overrides and rejects missing binaries before submission', async () => {
  const jobs = { submit: () => assert.fail('An invalid request must never be submitted.') };
  const start = new RelayStartTool('codex', new CodexRelayAdapter(async () => undefined), jobs);
  await assert.rejects(start.run({ prompt: 'fixture', model: '--unsafe' }), /Invalid Relay model/);
  await assert.rejects(start.run({ prompt: 'fixture', reasoning_effort: 'unrecognized' }), /Invalid Relay model/);
  await assert.rejects(start.run({ prompt: 'é'.repeat(100_000) + 'x' }), /200000 UTF-8 bytes/);
  await assert.rejects(start.run({ prompt: 'fixture', timeout_seconds: -1 }), /Invalid Relay timeout/);
  await assert.rejects(start.run({ prompt: 'fixture' }), /Install the Codex CLI/);
});

test('Codex Relay honors the local CODEX_BIN override without launching it', async t => {
  const { root } = await createTempHomes(t);
  withEnvOverrides(t, { CODEX_BIN: process.execPath });
  const adapter = new CodexRelayAdapter();
  assert.equal((await adapter.prepare({})).executable, await realpath(process.execPath));
  process.env.CODEX_BIN = join(root, 'missing codex');
  await assert.rejects(adapter.prepare({}), /CODEX_BIN must point to an executable Codex binary/);
});

test('Codex Relay deduplicates fixture launches and scopes cancellation and result output', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck Codex Relay fixture ');
  const workspace = join(root, 'workspace');
  const other = join(root, 'other');
  await Promise.all([mkdir(workspace), mkdir(other)]);
  const install = await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const runtime = join(env.AGENTDECK_HOME, 'runtime', 'releases', install.release, 'dist', 'runtime', 'relay');
  const submitter = join(root, 'submit Codex job.cjs');
  const report = join(workspace, 'worker.json');
  const prompt = 'é'.repeat(99_995) + '\n&|-flags\n';
  assert.equal(Buffer.byteLength(prompt), 200_000);
  // Node treats the adapter's first argument, exec, as a fixture script in its working directory.
  await writeFile(join(workspace, 'exec'), [
    'const { writeFileSync } = require("node:fs");',
    'process.stdin.setEncoding("utf8");',
    'let input = "";',
    'process.stdin.on("data", chunk => { input += chunk; });',
    'process.stdin.on("end", () => writeFileSync("worker.json", JSON.stringify({',
    '  input, args: process.argv.slice(2), jobId: process.env.AGENTDECK_RELAY_JOB_ID,',
    '  parentSessionId: process.env.AGENTDECK_PARENT_SESSION_ID,',
    '})));',
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  await writeFile(submitter, [
    `const { DurableRelayJobs } = require(${JSON.stringify(join(runtime, 'durable-jobs.js'))});`,
    `const { RelayStartTool } = require(${JSON.stringify(join(runtime, 'job-tools.js'))});`,
    `const { CodexRelayAdapter } = require(${JSON.stringify(join(runtime, 'provider-adapters.js'))});`,
    'const [workspace, key] = process.argv.slice(2);',
    'const prompt = require("node:fs").readFileSync(0, "utf8");',
    'const start = new RelayStartTool("codex", new CodexRelayAdapter(async () => process.execPath), new DurableRelayJobs());',
    'const request = { prompt, working_directory: workspace, model: "fixture-model", reasoning_effort: "high", idempotency_key: key ?? "retry-1" };',
    'Promise.all([start.run(request), start.run(request)]).then(ids => console.log(JSON.stringify(ids)))',
    '  .catch(error => { console.error(error.message); process.exitCode = 1; });',
  ].join('\n'));

  const submitterEnv = { ...env, AGENTDECK_PARENT_SESSION_ID: 'fixture-parent' };
  const submitted = runCli(submitter, submitterEnv, [workspace], { input: prompt });
  assert.equal(submitted.status, 0, submitted.stderr);
  const [first, repeated] = JSON.parse(submitted.stdout);
  assert.deepEqual(repeated, first);
  const id = first.job_id;
  assert.match(id, /^[a-f0-9]{16}$/);
  const jobs = new DurableRelayJobs(env.AGENTDECK_HOME, env.FLEET_DIR, env);
  const cancel = new RelayCancelTool('codex', 'codex', jobs, () => workspace);
  const reader = new RelayStatusTool('codex', new FleetJobReader(env.FLEET_DIR), () => workspace, jobs);
  const meta = join(workspace, '.worker-state', 'durable-jobs', 'runs', id, 'meta.json');
  const finished = () => eventually(async () => {
    const record = JSON.parse(await readFile(meta, 'utf8'));
    return record.finished_at && record;
  });
  try {
    const invoked = await eventually(() => readFile(report, 'utf8').then(JSON.parse).catch(() => undefined));
    assert.equal(invoked.input, prompt);
    assert.equal(invoked.jobId, id);
    assert.equal(invoked.parentSessionId, 'fixture-parent');
    assert.deepEqual(invoked.args, ['--sandbox', 'read-only', '--ignore-user-config', '--disable', 'apps',
      '--ephemeral', '--skip-git-repo-check', '--color', 'never', '-c', 'approval_policy="never"',
      '--model', 'fixture-model', '-c', 'model_reasoning_effort="high"', '-']);
    await eventually(async () => (await reader.run({ job_id: id })).status === 'running');
    const conflict = runCli(submitter, submitterEnv, [workspace], { input: 'changed prompt' });
    assert.notEqual(conflict.status, 0);
    assert.match(conflict.stderr, /already used for a different request/);
    assert.deepEqual(await readdir(join(env.FLEET_DIR, 'jobs')), [`${id}.json`]);
    await assert.rejects(cancel.run({ job_id: id, working_directory: other }), /No AgentDeck Relay job/);
    await assert.rejects(jobs.requestCancellation(workspace, id, 'claude'), /No AgentDeck Relay job/);
    assert.deepEqual(await cancel.run({ job_id: id }), { job_id: id, cancellation_requested: true });
    const ended = await finished();
    assert.deepEqual([ended.status, ended.quiescence.state], ['cancelled', 'verified_stopped']);
    assert.equal((await reader.run({ job_id: id })).status, 'cancelled');
    assert.deepEqual(await cancel.run({ job_id: id }), { job_id: id, cancellation_requested: false });
  } finally {
    await jobs.requestCancellation(workspace, id, 'codex');
    await finished();
  }

  const sensitive = 'sk-fixture_creds_123456789';
  await writeFile(join(workspace, 'exec'), `console.log("\\x1b[32mFixture answer ${sensitive}\\x1b[0m");`);
  const completed = runCli(submitter, env, [workspace, 'result-2'], { input: prompt });
  assert.equal(completed.status, 0, completed.stderr);
  const resultId = JSON.parse(completed.stdout)[0].job_id;
  await eventually(async () => (await reader.run({ job_id: resultId })).status === 'completed');
  assert.equal(Object.hasOwn(await reader.run({ job_id: resultId }), 'output'), false);
  const answer = await reader.run({ job_id: resultId, include_output: true });
  assert.equal(answer.output, 'Fixture answer [redacted]');
  assert.equal(answer.output_truncated, false);
  await assert.rejects(reader.run({ include_output: true }), /requires a job ID/);
});
