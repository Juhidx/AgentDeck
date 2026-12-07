const assert = require('node:assert/strict');
const children = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { once } = require('node:events');
const files = require('node:fs/promises');
const { chmod, mkdir, open, readFile, readdir, realpath, symlink, unlink, writeFile } = files;
const { join } = require('node:path');
const { test } = require('node:test');
const { installRuntime, launcherPath } = require('../dist/runtime/install');
const { withFileLock } = require('../dist/runtime/locks');
const { CrewStageTool } = require('../dist/runtime/relay/stage-tools');
const { StagedRelayWorkspaces } = require('../dist/runtime/relay/staged-workspaces');
const { FleetJobReader } = require('../dist/runtime/sources/fleet');
const { createTempHomes, eventually, preloadLauncher, runCli } = require('./helpers/fixture.cjs');

test('pre-launch stage abandonment releases claims after spawn failure, cancellation, and runner recovery', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck pre-launch stage ');
  const workspace = await realpath(root);
  const marker = join(workspace, 'worker-ran');
  const original = join(workspace, 'target.txt');
  await writeFile(original, 'original');
  const { release } = await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const installed = join(env.AGENTDECK_HOME, 'runtime', 'releases', release, 'dist', 'runtime');
  const { DurableRelayJobs } = require(join(installed, 'relay', 'durable-jobs'));
  const durable = new DurableRelayJobs(env.AGENTDECK_HOME, env.FLEET_DIR, env);
  const stages = new StagedRelayWorkspaces();
  const fleet = new FleetJobReader(env.FLEET_DIR);
  const command = { workspace, provider: 'codex', executable: process.execPath,
    args: ['-e', `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "unexpected worker")`] };
  const runDirectory = jobId => join(workspace, '.worker-state', 'durable-jobs', 'runs', jobId);
  const { spawn } = children;
  const preload = join(workspace, 'crash-after-consuming-spec.cjs');
  await writeFile(preload, [
    'const files = require("node:fs/promises");',
    'const unlink = files.unlink;',
    'files.unlink = async path => {',
    '  await unlink(path);',
    '  if (path.endsWith("launch.json")) process.exit(78);',
    '};',
  ].join('\n'));
  let crashedRunner;
  let detachedExit;
  let fault = 'spawn';
  const spawnWithFault = (executable, args, options) => {
    if (args[1] !== 'relay-run') return spawn(executable, args, options);
    assert.equal(args[0], launcherPath(env.AGENTDECK_HOME));
    assert.equal(args.length, 4);
    assert.match(options.env.AGENTDECK_RELAY_LAUNCH_TOKEN, /^[a-f0-9-]{36}$/);
    if (fault === 'spawn') throw Object.assign(new Error('Fixture spawn failure'), { code: 'ENOENT' });
    if (fault === 'crash') {
      crashedRunner = spawn(executable, ['-r', preload, ...args], options);
      detachedExit = once(crashedRunner, 'exit');
      return crashedRunner;
    }
    writeFileSync(join(runDirectory(args[3]), 'stop'), '');
    return spawn(executable, args, options);
  };
  const intercept = t.mock.method(children, 'spawn', spawnWithFault);
  let stage;
  let jobId;
  try {
    if (process.platform === 'win32') {
      await assert.rejects(durable.submitWrite(command, ['target.txt']), /Could not start the detached Relay runner/);
      assert.deepEqual((await stages.list(workspace)).stages, []);
    } else {
      const { stage_id: failedStage } = await stages.prepare(workspace, ['target.txt']);
      await assert.rejects(durable.submit({ ...command, stageId: failedStage }), /Could not start the detached Relay runner/);
      assert.equal((await stages.abandon(workspace, failedStage)).status, 'abandoned');
    }

    fault = 'cancel';
    stage = await stages.prepare(workspace, ['target.txt']);
    jobId = await durable.submit({ ...command, stageId: stage.stage_id });
  } finally {
    intercept.mock.restore();
  }
  const stopped = await eventually(async () => {
    const [job] = await fleet.readRelayJobs({ workspace, jobId });
    return job?.status === 'cancelled' && job;
  });
  assert.deepEqual(stopped.quiescence, { state: 'verified_stopped', scope: 'not_launched' });
  const [sidebarEntry] = await fleet.readRelayEntries({ workspace, jobId });
  assert.equal(sidebarEntry.abandonWorkspace, workspace);
  assert.equal(sidebarEntry.reviewWorkspace, undefined);
  assert.equal((await stages.apply(workspace, stage.stage_id)).reason, 'worker_exit_unverified');
  assert.equal((await stages.planAbandon(workspace, stage.stage_id, jobId)).status, 'ready');
  if (process.platform === 'win32') {
    const path = join(runDirectory(jobId), 'supervisor-receipt.json');
    const receipt = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(receipt.terminated_by, 'cancel_before_launch');
    await writeFile(path, JSON.stringify({ ...receipt, supervisor_started: '1' }));
    assert.equal((await stages.abandon(workspace, stage.stage_id)).reason, 'worker_exit_unverified');
    await writeFile(path, JSON.stringify(receipt));
  }
  const launcher = launcherPath(env.AGENTDECK_HOME);
  const abandoned = runCli(launcher, env, ['relay', 'abandon-stage', workspace, stage.stage_id]);
  assert.equal(abandoned.status, 0, abandoned.stderr);
  assert.equal(JSON.parse(abandoned.stdout).status, 'abandoned');
  const [releasedEntry] = await fleet.readRelayEntries({ workspace, jobId });
  assert.equal(releasedEntry.abandonWorkspace, undefined);

  if (process.platform === 'win32') {
    const failed = await durable.submitWrite({ ...command, executable: join(root, 'missing worker.exe') }, ['target.txt']);
    const [failedJob] = await eventually(async () => {
      const entries = await fleet.readRelayEntries({ workspace, jobId: failed.jobId });
      return entries[0]?.summary.status === 'failed' && entries;
    });
    assert.deepEqual(failedJob.summary.quiescence, { state: 'verified_stopped', scope: 'not_launched' });
    assert.equal(failedJob.abandonWorkspace, workspace);
    assert.equal(failedJob.reviewWorkspace, undefined);
    const directory = runDirectory(failed.jobId);
    await assert.rejects(readFile(join(directory, 'supervisor-ready.json')), { code: 'ENOENT' });
    const path = join(directory, 'supervisor-receipt.json');
    const receipt = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(receipt.terminated_by, 'worker_create_failed');
    assert.equal(receipt.worker_pid, null);
    await writeFile(path, JSON.stringify({ ...receipt, terminated_by: 'unverified_failure' }));
    assert.equal((await stages.abandon(workspace, failed.stageId)).reason, 'worker_exit_unverified');
    await writeFile(path, JSON.stringify(receipt));
    assert.equal((await stages.apply(workspace, failed.stageId)).reason, 'worker_exit_unverified');

    // Keep the native receipt but model a runner that exited before publishing its result.
    const metaPath = join(directory, 'meta.json');
    const terminal = JSON.parse(await readFile(metaPath, 'utf8'));
    assert.match(terminal.worker_launch_token_hash, /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(terminal).includes(receipt.launch_token));
    const queued = { ...terminal, status: 'queued', quiescence: undefined, finished_at: undefined, exit_code: undefined };
    await writeFile(metaPath, JSON.stringify(queued));
    const recover = () => eventually(() => {
      const result = runCli(launcher, env, ['relay', 'recover', 'codex', failed.jobId, workspace]);
      const reply = JSON.parse(result.stdout);
      if (reply.reason !== 'runner_exit_unverified' && reply.reason !== 'runner_lock_held') return result;
    }, { attempts: 15 });
    const expectUnverified = async () => {
      const result = await recover();
      assert.equal(result.status, 1, result.stderr);
      assert.equal(JSON.parse(result.stdout).reason, 'worker_exit_unverified');
      assert.deepEqual(JSON.parse(await readFile(metaPath, 'utf8')), JSON.parse(JSON.stringify(queued)));
    };
    await writeFile(path, JSON.stringify({ ...receipt, launch_token: 'wrong-token' }));
    await expectUnverified();
    await writeFile(path, JSON.stringify(receipt));
    const ready = join(directory, 'supervisor-ready.json');
    await writeFile(ready, '{}');
    await expectUnverified();
    await unlink(ready);
    const recovered = await recover();
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.deepEqual(JSON.parse(recovered.stdout), { job_id: failed.jobId, outcome: 'recovered', scope: 'not_launched' });
    assert.equal((await stages.apply(workspace, failed.stageId)).reason, 'worker_exit_unverified');
    assert.equal((await stages.abandon(workspace, failed.stageId)).status, 'abandoned');
  }

  fault = 'crash';
  const crashing = t.mock.method(children, 'spawn', spawnWithFault);
  const crashedStage = await stages.prepare(workspace, ['target.txt']);
  let crashedJob;
  try {
    crashedJob = await durable.submit({ ...command, stageId: crashedStage.stage_id });
    // The production submitter unrefs the runner. This fixture waits for its exit.
    crashedRunner.ref();
    assert.deepEqual(await detachedExit, [78, null]);
  } finally {
    crashing.mock.restore();
  }
  const crashDirectory = runDirectory(crashedJob);
  const meta = join(crashDirectory, 'meta.json');
  const pending = JSON.parse(await readFile(meta, 'utf8'));
  assert.equal(pending.worker_launch, 'pending');
  const recover = () => runCli(launcher, env, ['relay', 'recover', 'codex', crashedJob, workspace]);
  // Once handed to the supervisor, missing ready evidence alone never proves no launch.
  await writeFile(meta, JSON.stringify({ ...pending, worker_launch: 'starting' }));
  assert.equal(recover().status, 1);
  assert.equal((await stages.abandon(workspace, crashedStage.stage_id)).reason, 'worker_active');
  await writeFile(meta, JSON.stringify(pending));
  const recovered = recover();
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(JSON.parse(recovered.stdout), { job_id: crashedJob, outcome: 'recovered', scope: 'not_launched' });
  assert.equal((await stages.abandon(workspace, crashedStage.stage_id)).status, 'abandoned');
  assert.deepEqual((await stages.list(workspace)).stages, []);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  assert.equal(await readFile(original, 'utf8'), 'original');
});

test('the installed CLI stages exact files and reports scope violations and original drift without applying', async t => {
  const { env, root } = await createTempHomes(t, 'AgentDeck isolated workspace ');
  const workspace = await realpath(root);
  const source = join(workspace, 'src', 'selected.txt');
  await mkdir(join(workspace, 'src'));
  await writeFile(source, 'original');
  await writeFile(join(workspace, 'src', 'unrelated.txt'), 'private unrelated text');
  await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const relay = (mode, ...args) => runCli(launcherPath(env.AGENTDECK_HOME), env, ['relay', mode, workspace, ...args]);
  function result(mode, expectedExit, ...args) {
    const response = relay(mode, ...args);
    assert.equal(response.status, expectedExit, response.stderr);
    return JSON.parse(response.stdout);
  }
  const missingParent = relay('stage', 'new-folder/new.txt');
  assert.equal(missingParent.status, 1);
  assert.match(missingParent.stderr, /parent directory.*must exist before staging/);
  await mkdir(join(workspace, 'new-folder'));
  const staged = result('stage', 0, 'src/selected.txt', 'new-folder/new.txt');
  assert.equal(await readFile(join(workspace, '.worker-state', 'agentdeck-workspaces', '.gitignore'), 'utf8'), '*\n');
  const id = staged.stage_id;
  assert.deepEqual(await new StagedRelayWorkspaces().list(workspace), { stages: [{ stage_id: id, status: 'staged' }] });
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.deepEqual(staged.allowed_files, ['src/selected.txt', 'new-folder/new.txt']);
  assert.deepEqual(await readdir(join(staged.workspace, 'src')), ['selected.txt']);
  assert.equal(await readFile(join(staged.workspace, 'src', 'selected.txt'), 'utf8'), 'original');
  assert.deepEqual(result('inspect-stage', 0, id), { stage_id: id, status: 'staged', updated: [], missing: [], drifted: [] });
  const workerEnv = { ...env, AGENTDECK_RELAY_JOB_ID: 'f'.repeat(16) };
  const worker = (...args) => runCli(launcherPath(env.AGENTDECK_HOME), workerEnv, ['relay', ...args]);
  for (const args of [
    ['stage', workspace, 'unclaimed.txt'], ...['apply-stage', 'abandon-stage', 'recover-stage'].map(mode => [mode, workspace, id]),
    ...['recover', 'cancel'].map(mode => [mode, 'codex', workerEnv.AGENTDECK_RELAY_JOB_ID, workspace]),
  ]) {
    const denied = worker(...args);
    assert.equal(denied.status, 1, denied.stderr);
    assert.match(denied.stderr, /Relay workers cannot modify/);
  }
  const inspected = worker('inspect-stage', workspace, id);
  assert.equal(inspected.status, 0, inspected.stderr);
  assert.equal(JSON.parse(inspected.stdout).status, 'staged');
  const stages = new StagedRelayWorkspaces();
  await withFileLock(join(workspace, '.worker-state', 'agentdeck-workspaces', 'claims.lock'), async () => {
    const blocked = { stage_id: id, status: 'blocked', reason: 'stage_lock_held' };
    assert.deepEqual(await Promise.all([stages.inspect(workspace, id), stages.abandon(workspace, id)]), [blocked, blocked]);
  });
  const overlap = relay('stage', 'src/selected.txt');
  assert.equal(overlap.status, 1);
  assert.match(overlap.stderr, /overlaps active Relay stage/);
  assert.match(relay('stage', 'SRC/Selected.txt').stderr, /overlaps active Relay stage/);
  const independent = result('stage', 0, 'src/unrelated.txt');
  result('abandon-stage', 0, independent.stage_id);

  await unlink(join(staged.workspace, 'src', 'selected.txt'));
  await writeFile(join(staged.workspace, 'new-folder', 'new.txt'), 'new file');
  assert.deepEqual(result('inspect-stage', 0, id), {
    stage_id: id, status: 'staged', updated: ['new-folder/new.txt'], missing: ['src/selected.txt'], drifted: [],
  });
  if (process.platform !== 'win32') {
    await chmod(source, 0o700);
    assert.deepEqual(result('inspect-stage', 1, id).drifted, ['src/selected.txt']);
  }
  await writeFile(source, 'user edit');
  assert.deepEqual(result('inspect-stage', 1, id).drifted, ['src/selected.txt']);
  await writeFile(join(staged.workspace, 'extra.txt'), 'unexpected file');
  assert.deepEqual(result('inspect-stage', 1, id), { stage_id: id, status: 'scope_rejected' });
  assert.equal(await readFile(source, 'utf8'), 'user edit');
  const abandoned = result('abandon-stage', 0, id);
  assert.equal(abandoned.status, 'abandoned');
  assert.equal(abandoned.cleanup_pending, false);
  await assert.rejects(readdir(staged.workspace), { code: 'ENOENT' });
  result('abandon-stage', 0, result('stage', 0, 'src/selected.txt').stage_id);
});

test('staging rejects traversal, path aliases and symlinked parents and serializes overlapping claims', async t => {
  const { root } = await createTempHomes(t, 'AgentDeck staging scope ');
  const workspace = join(root, 'workspace');
  const external = join(root, 'outside');
  await Promise.all([mkdir(workspace), mkdir(external)]);
  await writeFile(join(external, 'outside.txt'), 'outside scope');
  await symlink(external, join(workspace, 'redirect'), 'junction');
  const stages = new StagedRelayWorkspaces();
  for (const path of ['../outside/outside.txt', 'x/../y', '/absolute', 'x.txt:stream', 'CON.txt',
    'file.txt.', '.worker-state/file', 'redirect/outside.txt']) {
    await assert.rejects(stages.prepare(workspace, [path]), /Relay .*(?:paths|directories)/);
  }
  await assert.rejects(stages.prepare(workspace, ['new/parent', 'new/parent/file']), /paths overlap/);
  await assert.rejects(stages.prepare(workspace, ['New/a', 'new/b']), /directory aliases overlap/);
  const outcomes = await Promise.allSettled([
    stages.prepare(workspace, ['new.txt']),
    stages.prepare(workspace, ['new.txt']),
  ]);
  const accepted = outcomes.find(outcome => outcome.status === 'fulfilled');
  const refused = outcomes.find(outcome => outcome.status === 'rejected');
  assert.ok(accepted);
  assert.match(refused.reason.message, /overlaps active Relay stage/);
  await stages.abandon(workspace, accepted.value.stage_id);
  assert.equal(await readFile(join(external, 'outside.txt'), 'utf8'), 'outside scope');
});

test('a detached fixture writes from its linked stage while a rejected launch leaves the offline claim usable', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck attached stage ');
  const workspace = await realpath(root);
  const original = join(workspace, 'target.txt');
  const drift = join(workspace, 'drift.txt');
  const marker = join(root, 'fixture cwd.json');
  const worker = join(root, 'fixture staged worker.cjs');
  await writeFile(original, 'original');
  await writeFile(drift, 'before');
  await writeFile(worker, [
    'const { writeFileSync } = require("node:fs");',
    'const { realpathSync } = require("node:fs");',
    'writeFileSync("target.txt", "staged edit");',
    'writeFileSync(process.argv[2], JSON.stringify({',
    '  cwd: realpathSync(process.cwd()), pwd: process.env.PWD,',
    '  inheritedGitDir: process.env.GIT_DIR ?? null, gitCeiling: process.env.GIT_CEILING_DIRECTORIES,',
    '}));',
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  const stages = new StagedRelayWorkspaces();
  const first = await stages.prepare(workspace, ['target.txt']);
  const second = await stages.prepare(workspace, ['drift.txt']);
  await writeFile(drift, 'changed before launch');
  const { release } = await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const installed = join(env.AGENTDECK_HOME, 'runtime', 'releases', release, 'dist', 'runtime');
  const { DurableRelayJobs } = require(join(installed, 'relay', 'durable-jobs'));
  const { FileReplacedError } = require(join(installed, 'files'));
  const durable = new DurableRelayJobs(env.AGENTDECK_HOME, env.FLEET_DIR,
    { ...env, PWD: workspace, GIT_DIR: join(workspace, '.git') });
  const fleet = new FleetJobReader(env.FLEET_DIR);
  const command = { workspace, provider: 'codex', executable: process.execPath, args: [worker, marker] };
  await assert.rejects(durable.submit({ ...command, stageId: second.stage_id }), /originals changed before launch/);
  assert.deepEqual(await fleet.readRelayJobs(), []);
  assert.equal((await stages.abandon(workspace, second.stage_id)).status, 'abandoned');

  const request = { ...command, stageId: first.stage_id, idempotencyKey: 'fixture' };
  const jobId = await durable.submit(request);
  const status = () => fleet.readRelayJobs({ workspace, jobId }).then(([job]) => job);
  try {
    const observed = await eventually(() => readFile(marker, 'utf8').then(JSON.parse).catch(() => undefined));
    assert.equal(observed.cwd, await realpath(first.workspace));
    assert.equal(observed.pwd, first.workspace);
    assert.equal(observed.inheritedGitDir, null);
    assert.equal(observed.gitCeiling, join(first.workspace, '..'));
    assert.equal(await readFile(original, 'utf8'), 'original');
    assert.equal(await readFile(join(first.workspace, 'target.txt'), 'utf8'), 'staged edit');
    const meta = join(workspace, '.worker-state', 'durable-jobs', 'runs', jobId, 'meta.json');
    let replaced = false;
    const replacement = t.mock.method(files, 'open', (path, ...args) => {
      if (path === meta && !replaced) {
        replaced = true;
        throw new FileReplacedError('Fixture replaced metadata during the retry.');
      }
      return open(path, ...args);
    });
    try {
      assert.equal(await durable.submit(request), jobId);
      assert.equal(replaced, true);
    } finally {
      replacement.mock.restore();
    }
    await assert.rejects(durable.submit({ ...command, stageId: first.stage_id }), /already attached/);
    await assert.rejects(durable.submit({ ...command, idempotencyKey: 'fixture' }), /different request/);
    const running = await eventually(async () => {
      const current = await status();
      return current?.status === 'running' && current;
    });
    assert.equal(running.stageId, first.stage_id);
    assert.deepEqual(await stages.inspect(workspace, first.stage_id), {
      stage_id: first.stage_id, status: 'attached', job_id: jobId, reason: 'worker_active',
    });
    assert.deepEqual(await stages.abandon(workspace, first.stage_id), {
      stage_id: first.stage_id, status: 'blocked', job_id: jobId, reason: 'worker_active',
    });
    await assert.rejects(stages.prepare(workspace, ['target.txt']), /overlaps active Relay stage/);
  } finally {
    await durable.requestCancellation(workspace, jobId, 'codex');
    await eventually(async () => (await status())?.status === 'cancelled');
  }
  assert.equal(await readFile(original, 'utf8'), 'original');
  assert.equal((await status()).stageId, first.stage_id);

  const inspect = () => stages.inspect(workspace, first.stage_id);
  if (process.platform !== 'win32') {
    const result = await eventually(async () => {
      const current = await inspect();
      return current.reason === 'worker_exit_unverified' && current;
    });
    assert.deepEqual(result, { stage_id: first.stage_id, status: 'attached', job_id: jobId, reason: 'worker_exit_unverified' });
    assert.equal((await stages.abandon(workspace, first.stage_id)).status, 'blocked');
    assert.equal((await stages.apply(workspace, first.stage_id)).status, 'blocked');
    assert.equal(await readFile(join(first.workspace, 'target.txt'), 'utf8'), 'staged edit');
    return;
  }

  const inspected = await eventually(async () => {
    const current = await inspect();
    return current.status === 'verified_stopped' && current;
  });
  assert.deepEqual(inspected, {
    stage_id: first.stage_id, status: 'verified_stopped', job_id: jobId, stop_scope: 'job_object',
    updated: ['target.txt'], missing: [], drifted: [], review_revision: inspected.review_revision,
  });
  assert.match(inspected.review_revision, /^[a-f0-9]{64}$/);
  const run = join(workspace, '.worker-state', 'durable-jobs', 'runs', jobId);
  const receiptPath = join(run, 'supervisor-receipt.json');
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  await unlink(receiptPath);
  await eventually(async () => (await inspect()).reason === 'worker_exit_unverified');
  await writeFile(receiptPath, JSON.stringify({ ...receipt, active_processes: 1 }));
  await eventually(async () => (await inspect()).reason === 'worker_exit_unverified');
  assert.equal((await stages.abandon(workspace, first.stage_id)).status, 'blocked');
  assert.equal(await readFile(join(first.workspace, 'target.txt'), 'utf8'), 'staged edit');
  await writeFile(receiptPath, JSON.stringify(receipt));
  const jobRecord = join(run, 'meta.json');
  const metadata = JSON.parse(await readFile(jobRecord, 'utf8'));
  await writeFile(jobRecord, JSON.stringify({ ...metadata, stage_id: jobId }));
  assert.equal((await inspect()).reason, 'job_unavailable');
  assert.equal((await stages.abandon(workspace, first.stage_id)).status, 'blocked');
  await writeFile(jobRecord, JSON.stringify({ ...metadata, status: 'runner_lost' }));
  const recoveredReview = await stages.inspect(workspace, first.stage_id, jobId);
  assert.equal(recoveredReview.status, 'verified_stopped');
  assert.deepEqual(recoveredReview.updated, ['target.txt']);
  assert.equal(recoveredReview.review_revision, undefined);
  assert.deepEqual(await stages.apply(workspace, first.stage_id), {
    stage_id: first.stage_id, job_id: jobId, status: 'blocked', reason: 'runner_lost',
  });
  assert.equal((await stages.planAbandon(workspace, first.stage_id, jobId)).status, 'ready');
  await writeFile(jobRecord, JSON.stringify(metadata));

  await writeFile(original, 'changed after the worker stopped');
  const cli = mode => eventually(() => {
    const result = runCli(launcherPath(env.AGENTDECK_HOME), env, ['relay', mode, workspace, first.stage_id]);
    const { reason } = JSON.parse(result.stdout);
    // A concurrent fixture can temporarily reuse the exited runner's PID.
    return reason === 'runner_exit_unverified' || reason === 'runner_lock_held' ? undefined : result;
  });
  const drifted = await cli('inspect-stage');
  assert.equal(drifted.status, 1, drifted.stderr);
  assert.deepEqual(JSON.parse(drifted.stdout).drifted, ['target.txt']);
  const abandoned = await cli('abandon-stage');
  assert.equal(abandoned.status, 0, abandoned.stderr);
  assert.equal(JSON.parse(abandoned.stdout).status, 'abandoned');
  await assert.rejects(readdir(first.workspace), { code: 'ENOENT' });
  assert.equal(await readFile(original, 'utf8'), 'changed after the worker stopped');

  // A Windows worker can complete before the first scheduled heartbeat.
  const deletion = join(workspace, 'delete.txt');
  const added = join(workspace, 'new.txt');
  await writeFile(deletion, 'review before deleting');
  const short = await stages.prepare(workspace, ['target.txt', 'new.txt', 'delete.txt']);
  const shortScript = 'const fs = require("node:fs"); fs.writeFileSync("target.txt", "applied replacement"); ' +
    'fs.writeFileSync("new.txt", "created in the stage"); fs.unlinkSync("delete.txt"); console.log("done");';
  const shortId = await durable.submit({ ...command, stageId: short.stage_id, args: ['-e', shortScript] });
  await eventually(async () => (await fleet.readRelayJobs({ workspace, jobId: shortId }))[0]?.status === 'completed');
  await eventually(async () => (await stages.inspect(workspace, short.stage_id)).status === 'verified_stopped');
  const stageArgs = { stage_id: short.stage_id, working_directory: workspace };
  const stageTool = mode => new CrewStageTool(mode, stages, {}, () => workspace, {});
  const { review_revision: reviewRevision } = await stageTool('status').run(stageArgs);
  assert.match(reviewRevision, /^[a-f0-9]{64}$/);
  const stagedTarget = join(short.workspace, 'target.txt');
  await writeFile(stagedTarget, 'changed after review');
  const staleReview = await stageTool('apply').run({ ...stageArgs, delete_files: ['delete.txt'], review_revision: reviewRevision });
  assert.equal(staleReview.reason, 'review_changed');
  assert.equal(await readFile(original, 'utf8'), 'changed after the worker stopped');
  assert.equal(await readFile(deletion, 'utf8'), 'review before deleting');
  await writeFile(stagedTarget, 'applied replacement');
  const commandStage = (mode, flags, extraEnv = {}) => eventually(() => {
    const result = runCli(launcherPath(env.AGENTDECK_HOME), { ...env, ...extraEnv }, ['relay', mode, workspace, short.stage_id, ...flags]);
    if (!result.stdout) return /Another AgentDeck operation holds/.test(result.stderr) ? undefined : result;
    const { reason } = JSON.parse(result.stdout);
    if (mode === 'recover-stage' && reason === 'stage_lock_held') return;
    return reason === 'runner_exit_unverified' || reason === 'runner_lock_held' ? undefined : result;
  });
  const apply = (...flags) => commandStage('apply-stage', flags);
  await withFileLock(join(workspace, '.worker-state', 'agentdeck-workspaces', 'claims.lock'), async () => {
    const busy = await apply('--delete', 'delete.txt');
    assert.equal(busy.status, 1, busy.stderr);
    assert.equal(JSON.parse(busy.stdout).reason, 'stage_lock_held');
  });
  const refused = await apply();
  assert.equal(refused.status, 1, refused.stderr);
  assert.equal(JSON.parse(refused.stdout).reason, 'deletion_review_required');
  assert.equal(await readFile(deletion, 'utf8'), 'review before deleting');
  assert.equal(await readFile(original, 'utf8'), 'changed after the worker stopped');
  await assert.rejects(readFile(added), { code: 'ENOENT' });
  const extra = join(short.workspace, 'unexpected.txt');
  await writeFile(extra, 'outside scope');
  const rejected = await apply('--delete', 'delete.txt');
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.deepEqual(JSON.parse(rejected.stdout), { stage_id: short.stage_id, job_id: shortId, status: 'scope_rejected' });
  await unlink(extra);
  await writeFile(original, 'drift before apply');
  assert.equal(JSON.parse((await apply('--delete', 'delete.txt')).stdout).status, 'drift_blocked');
  await writeFile(original, 'changed after the worker stopped');

  const preload = join(root, 'fixture interrupted apply.cjs');
  await writeFile(preload, [
    'const files = require("node:fs/promises");',
    'const rename = files.rename;',
    'files.rename = async (source, target) => {',
    '  await rename(source, target);',
    `  if (process.env.AGENTDECK_FIXTURE_INTERRUPT === "1" && target === ${JSON.stringify(original)}) process.exit(77);`,
    '};',
  ].join('\n'));
  await preloadLauncher(env.AGENTDECK_HOME, preload);
  const interrupted = await commandStage('apply-stage', ['--delete', 'delete.txt'], { AGENTDECK_FIXTURE_INTERRUPT: '1' });
  assert.equal(interrupted.status, 77, interrupted.stderr);
  assert.equal(await readFile(original, 'utf8'), 'applied replacement');
  assert.equal(await readFile(deletion, 'utf8'), 'review before deleting');
  const restored = await commandStage('recover-stage', []);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(JSON.parse(restored.stdout).status, 'rolled_back');
  assert.equal(await readFile(original, 'utf8'), 'changed after the worker stopped');

  const applied = await apply('--delete', 'delete.txt');
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).changed, 3);
  assert.equal(await readFile(original, 'utf8'), 'applied replacement');
  assert.equal(await readFile(added, 'utf8'), 'created in the stage');
  await assert.rejects(readFile(deletion), { code: 'ENOENT' });
  assert.equal(JSON.parse((await apply('--delete', 'delete.txt')).stdout).already_applied, true);
  assert.equal((await stages.inspect(workspace, short.stage_id)).status, 'applied');
  await stages.abandon(workspace, (await stages.prepare(workspace, ['target.txt'])).stage_id);
});
