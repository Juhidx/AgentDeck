const assert = require('node:assert/strict');
const { mkdir, readFile, readdir, realpath, unlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { installRuntime } = require('../dist/runtime/install');
const { RelayConsultSlots, RelayConsultTool } = require('../dist/runtime/relay/consult');
const { RelayCancelTool, RelayStartTool, RelayWriteStartTool } = require('../dist/runtime/relay/job-tools');
const { CodexRelayAdapter } = require('../dist/runtime/relay/providers/codex');
const { DurableRelayJobs } = require('../dist/runtime/relay/durable-jobs');
const { RelayStatusTool } = require('../dist/runtime/relay/status');
const { FleetJobReader } = require('../dist/runtime/sources/fleet');
const { StagedRelayWorkspaces } = require('../dist/runtime/relay/staged-workspaces');
const { createTempHomes, eventually, runCli, withEnvOverrides } = require('./helpers/fixture.cjs');

test('Codex Relay validates overrides and rejects missing binaries before submission', async () => {
  const jobs = { submit: () => assert.fail('An invalid request must never be submitted.') };
  const adapter = new CodexRelayAdapter(async () => undefined);
  const start = new RelayStartTool('codex', adapter, jobs);
  await assert.rejects(start.run({ prompt: 'fixture', model: '--unsafe' }), /Invalid Relay model/);
  await assert.rejects(start.run({ prompt: 'fixture', reasoning_effort: 'unrecognized' }), /Invalid Relay model/);
  await assert.rejects(start.run({ prompt: 'é'.repeat(100_000) + 'x' }), /200000 UTF-8 bytes/);
  await assert.rejects(start.run({ prompt: 'fixture', timeout_seconds: -1 }), /Invalid Relay timeout/);
  await assert.rejects(start.run({ prompt: 'fixture' }), /Install the Codex CLI/);
  await assert.rejects(adapter.prepare({ reasoningEffort: 'high"\nfixture' }), /Invalid Relay model or reasoning effort/);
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

  const writeAdapter = {
    provider: 'codex', reasoningEfforts: [], maxPromptBytes: 16, maxWritePromptBytes: 200,
    framePrompt(prompt, stage) {
      assert.deepEqual(stage.allowedFiles, ['owned.txt']);
      return `Provider framing\n${prompt}`;
    },
    prepareWrite: async () => ({ executable: process.execPath, args: [] }),
  };
  const framedStart = new RelayWriteStartTool('codex', writeAdapter, {
    async submitWrite(job, files) {
      assert.deepEqual(files, ['owned.txt']);
      assert.match(job.input, /^Provider framing\nEdit only the listed files/);
      assert.match(job.input, /Allowed files: \["owned\.txt"\]/);
      return { jobId: 'a'.repeat(16), stageId: 'b'.repeat(16) };
    },
  }, {});
  assert.equal(framedStart.definition.inputSchema.properties.prompt.maxLength, 200);
  assert.match((await framedStart.run(input)).stage_id, /^b{16}$/);
  await assert.rejects(framedStart.run({ ...input, prompt: 'é'.repeat(50) }), /after including its allowed file paths/);
  writeAdapter.framePrompt = () => 'x'.repeat(200_001);
  await assert.rejects(framedStart.run(input), /after provider framing/);
});

test('a staged consult retains its receipt when output is unavailable and shares the waiting limit', async () => {
  const jobId = 'c'.repeat(16);
  const stageId = 'f'.repeat(16);
  const starter = { definition: {}, run: async () => ({ job_id: jobId, stage_id: stageId }) };
  const status = { async readJob(_workspace, id, includeOutput) {
    assert.equal(id, jobId);
    if (includeOutput) throw new Error('Fixture answer unavailable.');
    return { jobId, stageId, status: 'completed' };
  } };
  const slots = new RelayConsultSlots();
  const write = new RelayConsultTool('codex', starter, status, () => '/fixture', 'write', slots);
  const read = new RelayConsultTool('codex', { ...starter, run: async () => ({ job_id: jobId }) }, {
    async readJob(_workspace, id, includeOutput) {
      assert.equal(id, jobId);
      if (includeOutput) throw new Error('Fixture answer unavailable.');
      return { jobId, status: 'completed' };
    },
  }, () => '/fixture', 'read', slots);
  const signal = new AbortController().signal;
  assert.deepEqual(await write.run({}, signal), {
    jobId, stageId, status: 'completed', job_id: jobId, stage_id: stageId, output_unavailable: true,
  });
  assert.deepEqual(await read.run({}, signal), {
    jobId, status: 'completed', job_id: jobId, output_unavailable: true,
  });
  const release = Array.from({ length: 8 }, () => slots.acquire());
  try {
    await assert.rejects(write.run({}, signal), /Too many waiting Relay consultations/);
    await assert.rejects(read.run({}, signal), /Too many waiting Relay consultations/);
  } finally {
    for (const free of release) free();
  }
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
    const status = new RelayStatusTool('codex', fleet, () => root, jobs);
    const consult = new RelayConsultTool('codex', start, status, () => root, 'write');
    const [finished] = await eventually(async () => {
      const current = await fleet.readRelayJobs({ workspace: root, jobId });
      return current[0]?.status === 'completed' && current;
    });
    assert.equal(finished.stageId, stageId);
    assert.equal(finished.timeoutSeconds, 0);
    assert.deepEqual(finished.requestedOverrides, { model: 'fixture-model', reasoningEffort: 'high' });
    assert.equal(await readFile(target, 'utf8'), 'original');
    const answer = await consult.run(request, new AbortController().signal);
    assert.equal(answer.job_id, jobId);
    assert.equal(answer.stage_id, stageId);
    const report = JSON.parse(answer.output);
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
      const result = await stages.inspect(root, stageId, jobId);
      return result.status === 'verified_stopped' && result;
    });
    assert.deepEqual(reviewed.updated, ['owned.txt']);
    assert.equal((await fleet.readRelayEntries({ workspace: root, jobId }))[0].reviewWorkspace, root);
    const whenRunnerStops = operation => eventually(async () => {
      const result = await operation();
      return result.reason === 'runner_exit_unverified' || result.reason === 'runner_lock_held' ? undefined : result;
    });
    const reviewFile = path => whenRunnerStops(() => stages.reviewFile(root, stageId, jobId, path));
    const applyStage = approval => whenRunnerStops(() => stages.apply(root, stageId, [], approval));
    const snapshot = await reviewFile('owned.txt');
    assert.equal(snapshot.status, 'available');
    assert.equal(snapshot.before, 'original');
    assert.equal(snapshot.after, 'staged edit');
    assert.equal(snapshot.originalDrifted, false);
    assert.equal((await stages.reviewFile(root, stageId, 'f'.repeat(16), 'owned.txt')).reason, 'job_unavailable');
    assert.equal((await reviewFile('../owned.txt')).status, 'unavailable');
    assert.equal((await reviewFile('exec')).status, 'unchanged');
    const stageFile = join(await stages.workerDirectory(root, stageId, jobId), 'owned.txt');
    await writeFile(stageFile, Buffer.from([0, 0xff]));
    assert.equal((await reviewFile('owned.txt')).status, 'unsupported_content');
    await writeFile(stageFile, 'staged edit');
    await writeFile(target, 'changed after staging');
    const driftedReview = await reviewFile('owned.txt');
    assert.equal(driftedReview.status, 'available');
    assert.equal(driftedReview.before, 'changed after staging');
    assert.equal(driftedReview.originalDrifted, true);
    assert.equal((await applyStage()).status, 'drift_blocked');
    assert.equal(await readFile(target, 'utf8'), 'changed after staging');
    await writeFile(target, 'original');
    const approval = { jobId, reviewRevision: reviewed.review_revision };
    assert.match(approval.reviewRevision, /^[a-f0-9]{64}$/);
    await writeFile(stageFile, 'edit made while confirming');
    const changedReview = await applyStage(approval);
    assert.equal(changedReview.reason, 'review_changed');
    assert.equal(await readFile(target, 'utf8'), 'original');
    await writeFile(stageFile, 'staged edit');
    const applied = await applyStage(approval);
    assert.equal(applied.status, 'applied');
    assert.equal(await readFile(target, 'utf8'), 'staged edit');
    assert.equal((await fleet.readRelayEntries({ workspace: root, jobId }))[0].reviewWorkspace, undefined);
    assert.equal((await stages.abandon(root, stageId, jobId)).reason, 'already_applied');

    await writeFile(join(root, 'exec'), [
      'const { writeFileSync } = require("node:fs");',
      'writeFileSync("owned.txt", "survives the caller");',
      'setTimeout(() => {}, 20000);',
    ].join('\n'));
    const controller = new AbortController();
    const waiting = consult.run({ ...request, idempotency_key: 'fixture-disconnect' }, controller.signal);
    const cancelledWait = assert.rejects(waiting, { name: 'AbortError' });
    const pending = await eventually(async () => (await fleet.readRelayJobs({ workspace: root }))
      .find(job => job.jobId !== jobId && job.status === 'running'));
    try {
      controller.abort();
      await cancelledWait;
      assert.equal((await status.run({ job_id: pending.jobId })).status, 'running');
      assert.equal((await stages.inspect(root, pending.stageId)).reason, 'worker_active');
      assert.equal((await stages.reviewFile(root, pending.stageId, pending.jobId, 'owned.txt')).reason, 'worker_active');
      assert.equal((await stages.planAbandon(root, pending.stageId, pending.jobId)).reason, 'worker_active');
      assert.equal(await readFile(target, 'utf8'), 'staged edit');
      await assert.rejects(readFile(join(root, '.worker-state', 'durable-jobs', 'runs', pending.jobId, 'stop')), { code: 'ENOENT' });
    } finally {
      controller.abort();
      await jobs.requestCancellation(root, pending.jobId, 'codex');
      await eventually(async () => (await status.run({ job_id: pending.jobId })).status === 'cancelled');
    }
    await eventually(async () => (await stages.planAbandon(root, pending.stageId, pending.jobId)).status === 'ready');
    assert.equal((await stages.abandon(root, pending.stageId, jobId)).reason, 'job_unavailable');
    const abandoned = await eventually(async () => {
      const result = await stages.abandon(root, pending.stageId, pending.jobId);
      return result.reason === 'runner_exit_unverified' || result.reason === 'runner_lock_held' ? undefined : result;
    });
    assert.equal(abandoned.status, 'abandoned');
    assert.equal((await fleet.readRelayEntries({ workspace: root, jobId: pending.jobId }))[0].reviewWorkspace, undefined);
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
    `const { CodexRelayAdapter } = require(${JSON.stringify(join(runtime, 'providers', 'codex.js'))});`,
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
    assert.deepEqual(invoked.args, ['--sandbox', 'read-only', '--ignore-user-config', '--ignore-rules', '--disable', 'apps',
      '--ephemeral', '--skip-git-repo-check', '--color', 'never', '-c', 'approval_policy="never"',
      '--strict-config', '--disable', 'hooks', '--disable', 'multi_agent',
      '-c', 'project_root_markers=[]', '-c', 'mcp_servers={}',
      '-c', `projects={ ${JSON.stringify(await realpath(workspace))} = { trust_level = "untrusted" } }`,
      '--model', 'fixture-model', '-c', 'model_reasoning_effort="high"', '-']);
    const running = await eventually(async () => {
      const current = await reader.run({ job_id: id });
      return current.status === 'running' && current;
    });
    assert.deepEqual(running.requestedOverrides, { model: 'fixture-model', reasoningEffort: 'high' });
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
  const stdout = join(workspace, '.worker-state', 'durable-jobs', 'runs', resultId, 'stdout.log');
  await writeFile(stdout, `Fixture answer ${sensitive} ${'🧪'.repeat(20_000)}`);
  const bounded = await reader.run({ job_id: resultId, include_output: true });
  assert.equal(Array.from(bounded.output).length, 16_384);
  assert.match(bounded.output, /^Fixture answer \[redacted\]/);
  assert.doesNotMatch(bounded.output, /\uFFFD/);
  assert.equal(bounded.output_truncated, true);
  await unlink(stdout);
  const unavailable = await reader.run({ job_id: resultId, include_output: true });
  assert.equal(unavailable.jobId, resultId);
  assert.equal(unavailable.status, 'completed');
  assert.equal(unavailable.output_unavailable, true);
  await assert.rejects(reader.run({ include_output: true }), /requires a job ID/);
});
