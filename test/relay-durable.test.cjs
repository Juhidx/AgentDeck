const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const files = require('node:fs/promises');
const { lstat, mkdir, readFile, realpath, rmdir, unlink, writeFile } = files;
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { readAlerts, updateAlertSettings } = require('../dist/runtime/alerts/store');
const { installRuntime } = require('../dist/runtime/install');
const { lockIsHeld, withFileLock } = require('../dist/runtime/locks');
const { DurableRelayJobs } = require('../dist/runtime/relay/durable-jobs');
const { PosixWorkerSupervisor } = require('../dist/runtime/relay/posix-worker');
const { KimiRelayAdapter } = require('../dist/runtime/relay/providers/kimi');
const { RelayAdapterRegistry } = require('../dist/runtime/relay/providers/registry');
const { RelayRunLifecycle } = require('../dist/runtime/relay/run-lifecycle');
const { StagedRelayWorkspaces } = require('../dist/runtime/relay/staged-workspaces');
const { FleetJobReader } = require('../dist/runtime/sources/fleet');
const { createTempHomes, eventually, preloadLauncher, runCli, withEnvOverrides } = require('./helpers/fixture.cjs');

function recoverAfterRunnerExit(recover) {
  // Under concurrent Windows tests a newly spawned CLI can briefly observe a recycled PID.
  return eventually(() => {
    const result = recover();
    if (result.status !== 1) return result;
    const { reason } = JSON.parse(result.stdout);
    return reason === 'runner_exit_unverified' || reason === 'runner_lock_held' ? undefined : result;
  }, { attempts: 20, interval: 50, message: 'Fixture runner PID remained in use.' });
}

test('Relay run lifecycle publishes handoff, throttles heartbeats, and commits the terminal outcome in order', async () => {
  const record = {
    id: 'c0d0e0f0a0b0c0d0', agent: 'kimi', owner: 'agentdeck-relay-v1',
    created_at: 500, timeout_seconds: 0, max_silence_s: 86400,
  };
  const exitProof = { containment: 'windows_job_object_no_breakaway', scope: 'job_object' };
  const publications = [];
  let now = 1000;
  let rejectNextWrite = false;
  const run = new RelayRunLifecycle({
    record, runner: { pid: 123, started_at: 100 }, exitProof, handoffTokenHash: 'fixture-digest',
  }, {
    async writeLog(events) { publications.push(['log', events.at(-1)[1]]); },
    async writeMetadata(meta) {
      if (rejectNextWrite) {
        rejectNextWrite = false;
        throw new Error('fixture metadata write failure');
      }
      publications.push(['metadata', meta]);
    },
  }, () => now);
  assert.equal(run.failedResult().quiescence, 'verified_stopped');
  await run.begin();
  now += 10;
  await run.prepareHandoff();
  assert.equal(run.failedResult().quiescence, 'unknown');
  const worker = { pid: 456 };
  now += 10;
  await run.recordActivity(worker);
  now += 4999;
  await run.recordActivity();
  assert.equal(publications.length, 5);
  now++;
  rejectNextWrite = true;
  await assert.rejects(run.recordActivity(), /fixture metadata write failure/);
  await run.recordActivity();
  now += 10;
  const result = { status: 'cancelled', quiescence: 'verified_stopped', containment: exitProof.containment };
  const finish = run.finish(result);
  const lateActivity = run.recordActivity({ pid: 789 });
  const duplicate = run.finish(result);
  const finishedAt = await finish;
  await lateActivity;
  assert.equal(await duplicate, finishedAt);
  now += 5000;
  await run.recordActivity(worker);
  assert.deepEqual(publications.map(([type, value]) => type === 'log' ? value : value.status),
    ['runner_started', 'queued', 'queued', 'worker_running', 'running', 'running', 'outcome=cancelled quiescence=verified_stopped', 'cancelled']);
  const records = publications.filter(([type]) => type === 'metadata').map(([, value]) => value);
  assert.deepEqual(records.map(meta => meta.runner.heartbeat_at), [1000, 1010, 1020, 6020, 6030]);
  assert.equal(records[0].worker_launch, 'pending');
  assert.equal(records[0].worker_launch_token_hash, undefined);
  assert.equal(records[1].worker_launch, 'starting');
  assert.equal(records[1].worker_launch_token_hash, 'fixture-digest');
  assert.deepEqual(records[2].quiescence, { state: 'active', containment: exitProof.containment });
  assert.deepEqual(records[3].worker, worker);
  assert.equal(records[4].quiescence.scope, 'job_object');
  assert.equal(records[4].finished_at, finishedAt);
});

test('Relay publishes completion and recovery when the provider cannot clean up', async t => {
  const { env, root } = await createTempHomes(t, 'AgentDeck Relay cleanup failure ');
  const workspace = await realpath(root);
  const jobId = 'c0d0e0f0a0b0c0d0';
  const directory = join(workspace, '.worker-state', 'durable-jobs', 'runs', jobId);
  const meta = join(directory, 'meta.json');
  const token = randomUUID();
  const now = Date.now();
  await mkdir(directory, { recursive: true });
  const queued = { id: jobId, agent: 'kimi', owner: 'agentdeck-relay-v1', status: 'queued', created_at: now,
    worker_launch: 'pending' };
  await writeFile(meta, JSON.stringify(queued));
  await writeFile(join(directory, 'launch.json'), JSON.stringify({
    executable: process.execPath, args: [], timeoutSeconds: 0, provider: 'kimi', token, createdAt: now,
  }));
  const proof = { containment: 'posix_process_group', scope: 'process_group' };
  const supervisor = {
    exitProof: proof, supportsStagedWrites: false,
    async recoverNeverLaunched() { return undefined; },
    async run() {
      await assert.rejects(lstat(join(directory, 'launch.json')), { code: 'ENOENT' });
      const handoff = JSON.parse(await readFile(meta, 'utf8'));
      assert.equal(handoff.status, 'queued');
      assert.equal(handoff.worker_launch, 'starting');
      assert.match(handoff.worker_launch_token_hash, /^[a-f0-9]{64}$/);
      await writeFile(join(directory, 'stdout.log'), 'fixture answer');
      return { status: 'completed', quiescence: 'verified_stopped', containment: proof.containment };
    },
  };
  let attempts = 0;
  const adapter = {
    provider: 'kimi',
    completedAnswer: stdout => stdout,
    async cleanupRun() {
      attempts++;
      throw new Error('private cleanup failure');
    },
  };
  const jobs = new DurableRelayJobs(env.AGENTDECK_HOME, env.FLEET_DIR, env, supervisor, undefined,
    new RelayAdapterRegistry([adapter]));
  const router = require('../dist/runtime/alerts/router');
  const routeRelayJob = router.routeRelayJob;
  const alerts = t.mock.method(router, 'routeRelayJob', async (event, home) => {
    if (event.status === 'completed') {
      const terminal = JSON.parse(await readFile(meta, 'utf8'));
      assert.equal(terminal.status, 'completed');
      assert.equal(event.occurredAt, new Date(terminal.finished_at).toISOString());
      assert.equal(await lockIsHeld(join(directory, 'runner.lock')), false);
    }
    return routeRelayJob(event, home);
  });
  await jobs.run(workspace, jobId, token);
  assert.equal(alerts.mock.callCount(), 1);
  assert.equal((await readAlerts(env.AGENTDECK_HOME)).history[0].event.status, 'completed');
  assert.equal(JSON.parse(await readFile(meta, 'utf8')).status, 'completed');
  assert.equal((await jobs.readOutput(workspace, jobId, 'kimi')).output, 'fixture answer');
  const log = await readFile(join(directory, 'runner.log'), 'utf8');
  assert.match(log, /cleanup_failed/);
  assert.doesNotMatch(log, /private cleanup failure/);

  await writeFile(meta, JSON.stringify(queued));
  assert.deepEqual(await jobs.recover(workspace, jobId, 'kimi'),
    { job_id: jobId, outcome: 'recovered', scope: 'not_launched' });
  assert.equal(JSON.parse(await readFile(meta, 'utf8')).status, 'runner_lost');
  assert.equal(attempts, 2);
});

test('Kimi scratch cleanup retries Windows locks and preserves a nonempty directory for diagnosis', async t => {
  const { root } = await createTempHomes(t, 'AgentDeck Kimi cleanup ');
  withEnvOverrides(t, { TEMP: root, TMP: root, TMPDIR: root });
  const id = 'c0d0e0f0a0b0c0d0';
  const name = `AgentDeck Kimi ${id}-abc123`;
  const scratch = join(root, name);
  const run = join(root, 'run');
  const marker = join(run, 'kimi-scratch');
  const payload = join(scratch, 'unexpected.txt');
  await Promise.all([mkdir(run), mkdir(scratch)]);
  await writeFile(marker, name);
  await writeFile(payload, 'leave this file');
  await writeFile(join(run, 'stdout.log'), 'temporary output');
  const adapter = new KimiRelayAdapter();
  await assert.rejects(adapter.cleanupRun(run, id), /cleanup failed/);
  assert.equal(await readFile(marker, 'utf8'), name);
  assert.equal(await readFile(payload, 'utf8'), 'leave this file');
  await assert.rejects(lstat(join(run, 'stdout.log')), { code: 'ENOENT' });
  await unlink(payload);

  let attempts = 0;
  t.mock.method(files, 'rmdir', path => {
    if (path === scratch && ++attempts === 1 && process.platform === 'win32') {
      throw Object.assign(new Error('Fixture busy scratch'), { code: 'EBUSY' });
    }
    return rmdir(path);
  });
  await adapter.cleanupRun(run, id);
  assert.equal(attempts, process.platform === 'win32' ? 2 : 1);
  await assert.rejects(lstat(scratch), { code: 'ENOENT' });
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
});

test('Relay recovery changes only an owned run with a confirmed dead runner and absent worker group', async t => {
  const { env, root } = await createTempHomes(t, 'AgentDeck recovery ');
  await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const workspace = await realpath(root);
  const jobId = 'd5c8e2374cc34a67';
  const directory = join(workspace, '.worker-state', 'durable-jobs', 'runs', jobId);
  const fleetJobs = join(env.FLEET_DIR, 'jobs');
  await Promise.all([directory, fleetJobs].map(path => mkdir(path, { recursive: true })));
  const meta = join(directory, 'meta.json');
  const input = join(directory, 'stdin');
  await writeFile(input, 'private fixture prompt');
  await writeFile(join(fleetJobs, `${jobId}.json`), JSON.stringify({ jobId, workdir: workspace, durableRunDir: directory }));
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
    { env, stdio: 'ignore', windowsHide: true, detached: true });
  const workerExit = once(worker, 'exit');
  t.after(async () => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
    await workerExit;
  });
  await once(worker, 'spawn');

  const windows = process.platform === 'win32';
  const job = {
    id: jobId, owner: 'agentdeck-relay-v1', agent: 'codex', status: 'running', created_at: Date.now(),
    runner: { pid: process.pid }, worker: { pid: worker.pid, ...(!windows && { process_group_id: worker.pid }) },
    quiescence: { state: 'active', containment: windows ? 'windows_job_object_no_breakaway' : 'posix_process_group' },
  };
  const launcher = join(env.AGENTDECK_HOME, 'launcher.cjs');
  const recover = (route = 'codex') => runCli(launcher, env, ['relay', 'recover', route, jobId, workspace]);
  function expectBlocked(result, reason) {
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { job_id: jobId, outcome: 'blocked', reason });
  }
  await writeFile(meta, JSON.stringify(job));
  assert.match(recover('claude').stderr, /No AgentDeck Relay job matches/);
  await withFileLock(join(directory, 'runner.lock'), async () => {
    expectBlocked(recover(), 'runner_lock_held');
  });
  expectBlocked(recover(), 'runner_exit_unverified');
  const runner = spawn(process.execPath, ['-e', ''], { env, stdio: 'ignore', windowsHide: true });
  await once(runner, 'exit');
  job.runner.pid = runner.pid;
  await writeFile(meta, JSON.stringify(job));
  expectBlocked(await recoverAfterRunnerExit(recover), 'worker_exit_unverified');
  assert.doesNotThrow(() => process.kill(worker.pid, 0));
  assert.deepEqual(JSON.parse(await readFile(meta, 'utf8')), job);

  worker.kill();
  await workerExit;
  if (windows) {
    expectBlocked(await recoverAfterRunnerExit(recover), 'worker_exit_unverified');
    assert.equal(JSON.parse(await readFile(meta, 'utf8')).status, 'running');
    return;
  }
  await eventually(() => {
    try { process.kill(-worker.pid, 0); } catch (error) { return error.code === 'ESRCH'; }
    return false;
  });
  const result = await recoverAfterRunnerExit(recover);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { job_id: jobId, outcome: 'recovered', scope: 'process_group' });
  const [discovered] = await new FleetJobReader(env.FLEET_DIR).readRelayJobs({ workspace, jobId });
  assert.equal(discovered.status, 'runner_lost');
  assert.deepEqual(JSON.parse(await readFile(meta, 'utf8')).quiescence,
    { state: 'verified_stopped', containment: 'posix_process_group', scope: 'process_group' });
  assert.deepEqual(JSON.parse(recover().stdout), { job_id: jobId, outcome: 'unchanged' });
  await assert.rejects(readFile(input), { code: 'ENOENT' });
});

test('Windows Relay recovery requires a matching native receipt and releases a failed job stage for review or abandon',
  { skip: process.platform !== 'win32' }, async t => {
    const { env, root } = await createTempHomes(t, 'AgentDeck Windows recovery ');
    const install = await installRuntime(process.execPath, env.AGENTDECK_HOME);
    const workspace = await realpath(root);
    const jobId = 'c5c8e2374cc34a67';
    const directory = join(workspace, '.worker-state', 'durable-jobs', 'runs', jobId);
    const meta = join(directory, 'meta.json');
    const input = join(directory, 'stdin');
    const receiptPath = join(directory, 'supervisor-receipt.json');
    const workerScript = join(root, 'fixture worker.cjs');
    const childMarker = join(root, 'fixture child.json');
    const original = join(workspace, 'target.txt');
    const token = randomUUID();
    await mkdir(directory, { recursive: true });
    await writeFile(input, 'private fixture prompt');
    await writeFile(original, 'original');
    const stages = new StagedRelayWorkspaces();
    const stage = await stages.prepare(workspace, ['target.txt']);
    await stages.attach(workspace, stage.stage_id, jobId);
    const createdAt = Date.now();
    await writeFile(meta, JSON.stringify({
      id: jobId, owner: 'agentdeck-relay-v1', agent: 'codex', status: 'queued', created_at: createdAt, stage_id: stage.stage_id,
    }));
    await writeFile(workerScript, [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'writeFileSync("target.txt", "partial edit");',
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore", windowsHide: true });',
      'child.once("spawn", () => writeFileSync(process.argv[2], JSON.stringify(child.pid)));',
      'setTimeout(() => {}, 20000);',
    ].join('\n'));
    await writeFile(join(directory, 'launch.json'), JSON.stringify({
      token, provider: 'codex', createdAt, timeoutSeconds: 0, stageId: stage.stage_id,
      executable: process.execPath, args: [workerScript, childMarker],
    }));

    const runtime = join(env.AGENTDECK_HOME, 'runtime', 'releases', install.release, 'dist', 'runtime', 'cli.js');
    const runner = spawn(process.execPath, [runtime, 'relay-run', workspace, jobId],
      { cwd: workspace, env: { ...env, AGENTDECK_RELAY_LAUNCH_TOKEN: token }, stdio: 'ignore', windowsHide: true, detached: true });
    const runnerExit = once(runner, 'exit');
    const readJson = async path => JSON.parse(await readFile(path, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return 'null';
      throw error;
    }));
    let active;
    let childPid;
    try {
      active = await eventually(async () => {
        const job = await readJson(meta);
        assert.ok(!job || job.status === 'queued' || job.status === 'running', 'Fixture runner stopped before recovery');
        return job?.status === 'running' && job;
      }, { message: 'Fixture runner did not publish native launch evidence.' });
      assert.equal(active.runner.pid, runner.pid);
      assert.ok(Number.isSafeInteger(active.runner.started_at));
      assert.match(active.worker.windows_launch.launch_token_hash, /^[a-f0-9]{64}$/);
      assert.ok(!JSON.stringify(active).includes(token));
      childPid = await eventually(() => readJson(childMarker));
    } finally {
      if (runner.exitCode === null && runner.signalCode === null) runner.kill();
      await runnerExit;
    }

    const receipt = await eventually(() => readJson(receiptPath), {
      message: 'Native supervisor did not publish a receipt.',
    }).catch(async error => {
      const stderr = await readFile(join(directory, 'stderr.log'), 'utf8');
      throw new Error(`${error.message} ${stderr.trim()}`, { cause: error });
    });
    assert.equal(receipt.terminated_by, 'parent_exit');
    assert.equal(receipt.job_empty_verified, true);
    assert.ok(receipt.total_processes >= 2);
    for (const pid of [active.worker.pid, childPid]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    const launcher = join(env.AGENTDECK_HOME, 'launcher.cjs');
    const recover = () => runCli(launcher, env, ['relay', 'recover', 'codex', jobId, workspace]);
    async function expectBlocked() {
      const result = await recoverAfterRunnerExit(recover);
      assert.equal(result.status, 1, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { job_id: jobId, outcome: 'blocked', reason: 'worker_exit_unverified' });
    }
    await unlink(receiptPath);
    await expectBlocked();
    await writeFile(receiptPath, 'invalid JSON');
    await expectBlocked();
    const { launch_token, ...receiptFacts } = receipt;
    await writeFile(receiptPath, JSON.stringify({ ...receiptFacts, launch_token_hash: active.worker.windows_launch.launch_token_hash }));
    await expectBlocked();
    for (const mismatch of [
      { launch_token: randomUUID() }, { supervisor_started: '1' }, { process_ids_in_list: 1 }, { breakaway_allowed: true },
    ]) {
      await writeFile(receiptPath, JSON.stringify({ ...receipt, ...mismatch }));
      await expectBlocked();
    }
    assert.deepEqual(await readJson(meta), active);
    assert.equal(await readFile(input, 'utf8'), 'private fixture prompt');
    const failed = { ...active, status: 'failed', quiescence: { state: 'unknown' }, finished_at: Date.now() };
    // Model a terminal publication made before the runner could verify the receipt.
    await writeFile(meta, JSON.stringify(failed));
    await expectBlocked();
    assert.deepEqual(await readJson(meta), failed);
    await writeFile(receiptPath, JSON.stringify(receipt));
    const differentProcess = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'],
      { env, stdio: 'ignore', windowsHide: true });
    const differentExit = once(differentProcess, 'exit');
    try {
      await once(differentProcess, 'spawn');
      await writeFile(meta, JSON.stringify({ ...failed, runner: { ...failed.runner, pid: differentProcess.pid } }));
      // Model a recycled PID by substituting the PID of a process born after the original runner.
      const result = recover();
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { job_id: jobId, outcome: 'recovered', scope: 'job_object' });
      assert.doesNotThrow(() => process.kill(differentProcess.pid, 0));
    } finally {
      if (differentProcess.exitCode === null && differentProcess.signalCode === null) differentProcess.kill();
      await differentExit;
    }
    const ended = await readJson(meta);
    assert.equal(ended.status, 'runner_lost');
    assert.equal(ended.finished_at, failed.finished_at);
    assert.deepEqual(ended.quiescence, { state: 'verified_stopped', containment: 'windows_job_object_no_breakaway', scope: 'job_object' });
    assert.deepEqual(JSON.parse(recover().stdout), { job_id: jobId, outcome: 'unchanged' });
    await assert.rejects(readFile(input), { code: 'ENOENT' });
    assert.equal((await stages.reviewFile(workspace, stage.stage_id, jobId, 'target.txt')).after, 'partial edit');
    assert.equal((await stages.apply(workspace, stage.stage_id)).reason, 'runner_lost');
    assert.equal((await stages.abandon(workspace, stage.stage_id)).status, 'abandoned');
    assert.equal(await readFile(original, 'utf8'), 'original');
  });

test('POSIX worker launch failures distinguish verified pre-spawn errors from active workers',
  { skip: process.platform === 'win32' }, async t => {
    const { env, root } = await createTempHomes(t);
    const request = {
      jobId: 'd'.repeat(16), token: 'fixture-token', executable: join(root, 'missing-executable'),
      args: [], workspace: root, directory: root, env, timeoutSeconds: 0,
    };
    const supervisor = new PosixWorkerSupervisor();
    const expected = { status: 'failed', quiescence: 'verified_stopped', noWorker: { kind: 'not_spawned' } };
    const heartbeat = () => assert.fail('A worker that never spawned cannot send a heartbeat.');
    assert.deepEqual(await supervisor.run(request, heartbeat), expected);
    await writeFile(join(root, 'stdin'), '');
    assert.deepEqual(await supervisor.run(request, heartbeat), expected);
  });

test('POSIX teardown rechecks a transient permissions response before declaring the group stopped',
  { skip: process.platform === 'win32' }, async t => {
    const { env, root } = await createTempHomes(t);
    await writeFile(join(root, 'stdin'), '');
    const kill = process.kill;
    let injected = false;
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid < 0 && signal === 0 && !injected) {
        injected = true;
        throw Object.assign(new Error('Fixture transient process-group check'), { code: 'EPERM' });
      }
      return kill.call(process, pid, signal);
    });
    const outcome = await new PosixWorkerSupervisor().run({
      jobId: 'd'.repeat(16), token: 'fixture-token', executable: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'], workspace: root, directory: root, env, timeoutSeconds: 0,
    }, async () => writeFile(join(root, 'stop'), ''));
    assert.equal(injected, true);
    assert.deepEqual([outcome.status, outcome.quiescence], ['cancelled', 'verified_stopped']);
  });

test('POSIX teardown escalates after denied SIGTERM and verifies exit after uncertain SIGKILL',
  { skip: process.platform === 'win32' }, async t => {
    const { env, root } = await createTempHomes(t);
    await writeFile(join(root, 'stdin'), '');
    const kill = process.kill;
    const signals = [];
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid >= 0 || !['SIGTERM', 'SIGKILL'].includes(signal)) return kill.call(process, pid, signal);
      signals.push(signal);
      // The first delivery was denied. The second may have reached the group
      // despite an ambiguous response, so only a separate probe can verify it.
      if (signal === 'SIGKILL') kill.call(process, pid, signal);
      throw Object.assign(new Error('Fixture uncertain signal'), { code: 'EPERM' });
    });
    const outcome = await new PosixWorkerSupervisor().run({
      jobId: 'e'.repeat(16), token: 'fixture-token', executable: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 4000)'], workspace: root, directory: root, env, timeoutSeconds: 0,
    }, async () => writeFile(join(root, 'stop'), ''));
    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
    assert.deepEqual([outcome.status, outcome.quiescence], ['cancelled', 'verified_stopped']);
  });

test('a detached Relay worker survives its caller and publishes the verified result', async t => {
  const { env, root } = await createTempHomes(t, 'AgentDeck durable fixture ');
  const install = await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const worker = join(root, 'long running worker.cjs');
  const submitter = join(root, 'submit Relay job.cjs');
  const marker = join(root, 'worker.json');
  const relayModule = resolve(env.AGENTDECK_HOME, 'runtime', 'releases', install.release, 'dist', 'runtime', 'relay', 'durable-jobs.js');
  await writeFile(worker, [
    'const { spawn } = require("node:child_process");',
    'const { writeFileSync } = require("node:fs");',
    'process.stdin.setEncoding("utf8");',
    'let input = "";',
    'let stopping = false;',
    'let descendant;',
    'let descendantExited = false;',
    'process.on("SIGTERM", () => {',
    '  stopping = true;',
    '  if (!descendant || descendantExited) process.exit(0);',
    '});',
    'process.stdin.on("data", chunk => { input += chunk; });',
    'process.stdin.on("end", () => {',
    '  descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });',
    '  descendant.once("exit", () => { descendantExited = true; if (stopping) process.exit(0); });',
    '  descendant.once("spawn", () => writeFileSync(process.argv[2], JSON.stringify({',
    '    pid: process.pid, child: descendant.pid, input, parent: process.env.AGENTDECK_PARENT_SESSION_ID,',
    '    provider: process.env.AGENTDECK_PARENT_PROVIDER, jobId: process.env.AGENTDECK_RELAY_JOB_ID,',
    '  })));',
    '});',
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  await writeFile(submitter, [
    `const { DurableRelayJobs } = require(${JSON.stringify(relayModule)});`,
    'const [workspace, worker, marker, timeout] = process.argv.slice(2);',
    'new DurableRelayJobs().submit({ provider: "codex", workspace, executable: process.execPath, args: [worker, marker],',
    '  input: "fixture input", ...(timeout && { timeoutSeconds: Number(timeout) }),',
    '  parentProvider: "claude", parentSessionId: "fixture-parent" })',
    '  .then(id => console.log(id)).catch(error => { console.error(error.message); process.exitCode = 1; });',
  ].join('\n'));

  // The submitter must exit before the fixture worker finishes. It shares no stdio with the detached runner.
  const submitted = runCli(submitter, { ...env, AGENTDECK_PARENT_SESSION_ID: 'stale-parent' }, [root, worker, marker]);
  assert.equal(submitted.status, 0, submitted.stderr);
  const jobId = submitted.stdout.trim();
  assert.match(jobId, /^[a-f0-9]{16}$/);
  const jobDirectory = id => join(root, '.worker-state', 'durable-jobs', 'runs', id);
  const readMetadata = directory => readFile(join(directory, 'meta.json'), 'utf8').then(JSON.parse).catch(() => undefined);
  const finished = directory => eventually(async () => {
    const row = await readMetadata(directory);
    return row?.finished_at && row;
  });
  const run = jobDirectory(jobId);
  const stop = join(run, 'stop');
  const relayCli = (mode, route = 'codex', workspace = root) =>
    runCli(join(env.AGENTDECK_HOME, 'launcher.cjs'), env, ['relay', mode, route, jobId, workspace]);
  try {
    const observed = await eventually(() => readFile(marker, 'utf8').then(JSON.parse).catch(() => undefined));
    assert.equal(observed.jobId, jobId);
    assert.equal(observed.input, 'fixture input');
    assert.equal(observed.parent, 'fixture-parent');
    assert.equal(observed.provider, 'claude');
    const fleet = new FleetJobReader(env.FLEET_DIR);
    const running = await eventually(async () => (await fleet.readRelayJobs()).find(job => job.status === 'running'));
    assert.equal(running.jobId, jobId);
    assert.equal(running.timeoutSeconds, 0);
    assert.equal(running.maxSilenceSeconds, 86_400);
    const activeLog = await readFile(join(run, 'runner.log'), 'utf8');
    assert.deepEqual(activeLog.trim().split('\n').map(line => line.slice(25)),
      ['queued', 'runner_started', 'worker_running']);
    const [active] = await fleet.readRelayEntries({ jobId, includeLogSizes: true });
    assert.deepEqual(active.logSizes.find(({ stream }) => stream === 'runner'),
      { stream: 'runner', bytes: Buffer.byteLength(activeLog) });
    assert.equal(running.supervisor, process.platform === 'win32' ? 'windows-job-object' : 'posix-pgid');
    assert.equal(running.parentProvider, 'claude');
    assert.doesNotThrow(() => process.kill(observed.pid, 0));
    if (process.platform !== 'win32') {
      assert.equal((await readMetadata(run)).worker.process_group_id, observed.pid);
      assert.doesNotThrow(() => process.kill(-observed.pid, 0));
    }
    const listed = relayCli('status');
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout).quiescence, { state: 'active' });
    const wrongWorkspace = join(root, 'Unrelated workspace');
    await mkdir(wrongWorkspace);
    for (const result of [relayCli('cancel', 'claude'), relayCli('cancel', 'codex', wrongWorkspace)]) {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /No AgentDeck Relay job matches/);
    }
    await assert.rejects(readFile(stop), { code: 'ENOENT' });
    const cancel = relayCli('cancel');
    assert.equal(cancel.status, 0, cancel.stderr);
    assert.deepEqual(JSON.parse(cancel.stdout), { job_id: jobId, cancellation_requested: true });
    const ended = await finished(run);
    const proof = { state: 'verified_stopped', scope: process.platform === 'win32' ? 'job_object' : 'process_group' };
    assert.equal(ended.status, 'cancelled');
    assert.equal(ended.max_silence_s, 86_400);
    const runnerLog = await readFile(join(run, 'runner.log'), 'utf8');
    assert.match(runnerLog, /outcome=cancelled quiescence=verified_stopped\n$/);
    assert.doesNotMatch(runnerLog, /fixture input|fixture-parent|long running worker/);
    assert.equal(ended.quiescence.scope, proof.scope);
    assert.doesNotMatch(JSON.stringify(ended), /fixture input|long running worker/);
    assert.equal((await fleet.readRelayJobs())[0].status, 'cancelled');
    assert.deepEqual(JSON.parse(relayCli('status').stdout).quiescence, proof);
    assert.deepEqual(JSON.parse(relayCli('cancel').stdout), { job_id: jobId, cancellation_requested: false });
    await assert.rejects(readFile(join(run, 'stdin')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(run, 'launch.json')), { code: 'ENOENT' });
    for (const pid of [observed.pid, observed.child]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    if (process.platform !== 'win32') assert.throws(() => process.kill(-observed.pid, 0), { code: 'ESRCH' });
  } finally {
    await writeFile(stop, '');
    await finished(run);
  }

  const timed = runCli(submitter, env, [root, worker, join(root, 'timed worker.json'), '1']);
  assert.equal(timed.status, 0, timed.stderr);
  const timeoutId = timed.stdout.trim();
  assert.match(timeoutId, /^[a-f0-9]{16}$/);
  const timeoutRun = jobDirectory(timeoutId);
  try {
    const ended = await finished(timeoutRun);
    assert.deepEqual([ended.status, ended.timeout_seconds, ended.quiescence.state], ['timed_out', 1, 'verified_stopped']);
    assert.equal(ended.max_silence_s, 61);
  } finally {
    await writeFile(join(timeoutRun, 'stop'), '');
    await finished(timeoutRun);
  }

  await writeFile(worker, 'console.log("fixture output");');
  const short = runCli(submitter, env, [root, worker, marker]);
  assert.equal(short.status, 0, short.stderr);
  const shortId = short.stdout.trim();
  assert.match(shortId, /^[a-f0-9]{16}$/);
  const shortRun = jobDirectory(shortId);
  const ended = await finished(shortRun);
  assert.deepEqual([ended.status, ended.exit_code, ended.quiescence.state], ['completed', 0, 'verified_stopped']);
  assert.match(await readFile(join(shortRun, 'stdout.log'), 'utf8'), /fixture output/);

  const { AGENTDECK_HOME: home } = env;
  const alertFor = (id, delivery) => eventually(async () => (await readAlerts(home)).history.find(record =>
    record.event.jobId === id && record.delivery === delivery));
  assert.equal((await alertFor(jobId, 'disabled')).event.status, 'cancelled');
  assert.equal((await alertFor(timeoutId, 'disabled')).event.status, 'timed_out');
  assert.deepEqual((await alertFor(shortId, 'disabled')).event, {
    kind: 'relay.job', provider: 'codex', route: 'codex', jobId: shortId, status: 'completed',
    occurredAt: new Date(ended.finished_at).toISOString(),
  });

  const preload = join(root, 'desktop-fixture.cjs');
  const desktopLog = join(root, 'desktop calls.jsonl');
  await writeFile(preload, [
    'const child = require("node:child_process");',
    'const { appendFileSync } = require("node:fs");',
    'if (process.argv[2] === "deliver-alert") child.execFile = (executable, args, options, callback) => {',
    `  appendFileSync(${JSON.stringify(desktopLog)}, JSON.stringify(args) + "\\n");`,
    '  queueMicrotask(() => callback(null, "", ""));',
    '};',
  ].join('\n'));
  await preloadLauncher(home, preload);
  await updateAlertSettings({ desktopEnabled: true }, home);
  for (const [script, status] of [['console.log("fixture output");', 'completed'], ['process.exitCode = 1;', 'failed']]) {
    await writeFile(worker, script);
    const submission = runCli(submitter, env, [root, worker, marker]);
    assert.equal(submission.status, 0, submission.stderr);
    const id = submission.stdout.trim();
    assert.equal((await alertFor(id, 'sent')).event.status, status);
    assert.equal((await readAlerts(home)).history.filter(record => record.event.jobId === id).length, 1);
  }
  assert.equal((await readFile(desktopLog, 'utf8')).trim().split('\n').length, 2);
  await updateAlertSettings({ desktopEnabled: false }, home);

  if (process.platform === 'win32') return;
  const stubbornMarker = join(root, 'stubborn worker');
  const termMarker = stubbornMarker + '.term';
  await writeFile(worker, [
    'const { writeFileSync } = require("node:fs");',
    'const marker = process.argv[2];',
    'process.on("SIGTERM", () => writeFileSync(marker + ".term", "SIGTERM"));',
    'writeFileSync(marker, String(process.pid));',
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  const stubborn = runCli(submitter, env, [root, worker, stubbornMarker]);
  assert.equal(stubborn.status, 0, stubborn.stderr);
  const stubbornId = stubborn.stdout.trim();
  assert.match(stubbornId, /^[a-f0-9]{16}$/);
  const stubbornRun = jobDirectory(stubbornId);
  try {
    const pid = Number(await eventually(() => readFile(stubbornMarker, 'utf8').catch(() => undefined)));
    await writeFile(join(stubbornRun, 'stop'), '');
    const stopped = await finished(stubbornRun);
    assert.equal(await readFile(termMarker, 'utf8'), 'SIGTERM');
    assert.deepEqual([stopped.status, stopped.quiescence.state], ['cancelled', 'verified_stopped']);
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
  } finally {
    await writeFile(join(stubbornRun, 'stop'), '');
    await finished(stubbornRun);
  }
});

test('Relay binary resolution rejects UNC paths, sanitizes probe environments, and validates Antigravity cleanup IDs', async t => {
  const { resolveRelayBinary } = require('../dist/runtime/relay/providers/executable');
  const { AgyRelayAdapter } = require('../dist/runtime/relay/providers/agy');
  const { withEnvOverrides } = require('./helpers/fixture.cjs');

  let discoveredCalled = false;
  if (process.platform === 'win32') {
    withEnvOverrides(t, { AGY_BIN: '\\\\server\\share\\agy.exe' });
    await assert.rejects(
      resolveRelayBinary('AGY_BIN', async () => { discoveredCalled = true; return undefined; }),
      /AGY_BIN must point to an executable Antigravity binary\./,
    );
    assert.equal(discoveredCalled, false);
    withEnvOverrides(t, { AGY_BIN: undefined });
    assert.equal(await resolveRelayBinary('AGY_BIN', async () => '\\\\server\\share\\agy.exe'), undefined);
  } else {
    withEnvOverrides(t, { AGY_BIN: 'relative/agy' });
    await assert.rejects(
      resolveRelayBinary('AGY_BIN', async () => undefined),
      /AGY_BIN must point to an executable Antigravity binary\./,
    );
  }

  const adapter = new AgyRelayAdapter();
  await assert.rejects(adapter.cleanupRun('/unused', '..'), /Invalid Antigravity Relay job identifier\./);
  await assert.rejects(adapter.cleanupRun('/unused', 'not-hex'), /Invalid Antigravity Relay job identifier\./);

  for (const platform of ['darwin', 'linux']) {
    const isolated = new AgyRelayAdapter(async () => assert.fail('Unsupported platform must skip binary discovery'), platform);
    assert.equal(await isolated.readyForRead(), false);
    await assert.rejects(isolated.prepare({}), /private-home sign-in is verified on this platform/);
  }
});

test('processStartedAt and recordedRunnerExited detect PID reuse across platforms without false positives', async () => {
  const { processStartedAt } = require('../dist/runtime/processes');
  const { recordedRunnerExited } = require('../dist/runtime/relay/run-record');

  const startedAt = await processStartedAt(process.pid);
  assert.equal(typeof startedAt, 'number');
  assert.ok(startedAt > 0 && startedAt <= Date.now() + 5_000);
  assert.equal(await recordedRunnerExited({ pid: process.pid, started_at: startedAt }), false);
  assert.equal(await recordedRunnerExited({ pid: process.pid, started_at: startedAt - 10_000 }), true);
});
