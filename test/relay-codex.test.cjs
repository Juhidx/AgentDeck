const assert = require('node:assert/strict');
const { mkdir, readFile, readdir, realpath, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { installRuntime } = require('../dist/runtime/install');
const { RelayCancelTool, RelayStartTool, RelayWriteStartTool } = require('../dist/runtime/relay/job-tools');
const { CodexRelayAdapter } = require('../dist/runtime/relay/provider-adapters');
const { DurableRelayJobs } = require('../dist/runtime/relay/durable-jobs');
const { RelayStatusTool } = require('../dist/runtime/relay/status');
const { FleetJobReader } = require('../dist/runtime/sources/fleet');
const { StagedRelayWorkspaces } = require('../dist/runtime/relay/staged-workspaces');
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

test('Codex Relay write starts require an explicit stage scope and refuse worker requests', async () => {
  const adapter = new CodexRelayAdapter(async () => assert.fail('Invalid writes must not resolve the provider binary.'));
  const jobs = { submitWrite: () => assert.fail('Invalid writes must not reach submission.') };
  const start = new RelayWriteStartTool('codex', adapter, jobs, {});
  const input = { prompt: 'fixture', working_directory: '/fixture', allowed_files: ['owned.txt'] };
  await assert.rejects(start.run({ prompt: input.prompt, allowed_files: input.allowed_files }), /require a working directory/);
  await assert.rejects(start.run({ ...input, allowed_files: [] }), /allowed file paths/);
  await assert.rejects(start.run({ ...input, allowed_files: ['../outside.txt'] }), /exact relative files/);
  await assert.rejects(start.run({ ...input, prompt: 'x'.repeat(200_000) }), /after including its allowed file paths/);
  const worker = new RelayWriteStartTool('codex', adapter, jobs, { AGENTDECK_RELAY_JOB_ID: 'f'.repeat(16) });
  await assert.rejects(worker.run(input), /workers cannot start/);
});

test('Windows Codex write start links the staged fixture and deduplicates before copying files',
  { skip: process.platform !== 'win32' }, async t => {
    const { env, root: fixtureRoot } = await createTempHomes(t, 'AgentDeck Codex write ');
    const root = await realpath(fixtureRoot);
    const target = join(root, 'owned.txt');
    await writeFile(target, 'original');
    await writeFile(join(root, 'other.txt'), 'private unrelated file');
    // Node treats the adapter's exec argument as this fixture program in the stage.
    await writeFile(join(root, 'exec'), [
      'const { existsSync, readFileSync, writeFileSync } = require("node:fs");',
      'const input = readFileSync(0, "utf8");',
      'writeFileSync("owned.txt", "staged edit");',
      'console.log(JSON.stringify({ args: process.argv.slice(2), scope: input.startsWith("Edit only"),',
      '  fileList: input.includes(\'Allowed files: ["exec","owned.txt"]\'), unrelated: existsSync("other.txt") }));',
    ].join('\n'));
    const install = await installRuntime(process.execPath, env.AGENTDECK_HOME);
    const runtime = join(env.AGENTDECK_HOME, 'runtime', 'releases', install.release, 'dist', 'runtime', 'relay');
    const { DurableRelayJobs: InstalledJobs } = require(join(runtime, 'durable-jobs'));
    const jobs = new InstalledJobs(env.AGENTDECK_HOME, env.FLEET_DIR, env);
    const start = new RelayWriteStartTool('codex', new CodexRelayAdapter(async () => process.execPath), jobs, {});
    const request = { prompt: 'change a fixture file', working_directory: root, allowed_files: ['exec', 'owned.txt'],
      model: 'fixture-model', reasoning_effort: 'high', idempotency_key: 'fixture-write' };
    const [submitted, repeated] = await Promise.all([start.run(request), start.run(request)]);
    assert.deepEqual(repeated, submitted);
    await assert.rejects(start.run({ ...request, allowed_files: ['exec', 'other.txt'] }), /different request/);
    const { job_id: jobId, stage_id: stageId } = submitted;
    const fleet = new FleetJobReader(env.FLEET_DIR);
    const [finished] = await eventually(async () => {
      const current = await fleet.readRelayJobs({ workspace: root, jobId });
      return current[0]?.status === 'completed' && current;
    });
    assert.equal(finished.stageId, stageId);
    assert.equal(finished.timeoutSeconds, 0);
    assert.equal(await readFile(target, 'utf8'), 'original');
    const report = JSON.parse((await jobs.readOutput(root, jobId, 'codex')).output);
    assert.equal(report.scope, true);
    assert.equal(report.fileList, true);
    assert.equal(report.unrelated, false);
    assert.deepEqual(report.args.slice(0, 2), ['--sandbox', 'workspace-write']);
    for (const required of ['--ignore-user-config', '--ignore-rules', '--strict-config', 'hooks', 'multi_agent',
      'approval_policy="never"', 'sandbox_workspace_write.writable_roots=[]',
      'sandbox_workspace_write.exclude_tmpdir_env_var=true', 'sandbox_workspace_write.exclude_slash_tmp=true',
      'sandbox_workspace_write.network_access=false', 'mcp_servers={}', 'project_root_markers=[]',
      'windows.sandbox="unelevated"', 'fixture-model', 'model_reasoning_effort="high"']) {
      assert.ok(report.args.includes(required), required);
    }
    const stages = new StagedRelayWorkspaces();
    assert.deepEqual((await stages.list(root)).stages, [{ stage_id: stageId, status: 'attached', job_id: jobId }]);
    const reviewed = await eventually(async () => {
      const result = await stages.inspect(root, stageId);
      return result.status === 'verified_stopped' && result;
    });
    assert.deepEqual(reviewed.updated, ['owned.txt']);
    const applied = await stages.apply(root, stageId);
    assert.equal(applied.status, 'applied');
    assert.equal(await readFile(target, 'utf8'), 'staged edit');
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
