const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { readFile, stat, writeFile } = require('node:fs/promises');
const { dirname, join, resolve } = require('node:path');
const { test } = require('node:test');
const { hash } = require('../dist/runtime/files');
const { installRuntime, launcherPath } = require('../dist/runtime/install');
const { FleetJobReader } = require('../dist/runtime/sources/fleet');
const { createTempHomes, eventually, runCli } = require('./helpers/fixture.cjs');

test('the installed Windows supervisor caches its build and cancels a complete fixture process tree',
  { skip: process.platform !== 'win32' }, async t => {
    const { env, root } = await createTempHomes(t, 'AgentDeck supervisor fixture ');
    await installRuntime(process.execPath, env.AGENTDECK_HOME);
    const prepare = () => {
      const completed = runCli(launcherPath(env.AGENTDECK_HOME), env, ['runtime', 'prepare-supervisor'], { timeout: 45_000 });
      assert.equal(completed.status, 0, completed.stderr);
      assert.equal(completed.stderr, '');
      return JSON.parse(completed.stdout);
    };
    const compiled = prepare();
    assert.equal(compiled.supervisor, 'windows-job-object');
    assert.equal(dirname(compiled.path), join(env.AGENTDECK_HOME, 'bin'));
    assert.match(compiled.path, /windows-job-supervisor-[a-f0-9]{64}\.exe$/);
    const original = await stat(compiled.path);
    assert.deepEqual(prepare(), compiled);
    assert.equal((await stat(compiled.path)).mtimeMs, original.mtimeMs);

    await writeFile(`${compiled.path}.sha256`, 'invalid cache checksum');
    assert.deepEqual(prepare(), compiled);
    assert.equal(await readFile(`${compiled.path}.sha256`, 'utf8'), hash(await readFile(compiled.path)) + '\n');

    const script = join(root, 'fixture worker.cjs');
    const ready = join(root, 'ready.json');
    const receipt = join(root, 'receipt.json');
    const stop = join(root, 'stop');
    const workerReady = join(root, 'worker ready.json');
    await writeFile(script, [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });',
      'child.once("spawn", () => writeFileSync(process.argv[2], JSON.stringify({ worker: process.pid, child: child.pid, argument: process.argv[3] })));',
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const token = randomUUID();
    const jobId = 'c'.repeat(16);
    const argument = 'space " quote and trailing slash \\';
    const supervisor = spawn(compiled.path, [
      '--job-id', jobId, '--token', token, '--ready-file', ready, '--receipt-file', receipt,
      '--stop-file', stop, '--cwd', root, '--parent-pid', String(process.pid),
      '--', process.execPath, script, workerReady, argument,
    ], { env, windowsHide: true, timeout: 20_000, stdio: ['ignore', 'ignore', 'pipe'] });
    const completion = once(supervisor, 'close');
    let stderr = '';
    supervisor.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    try {
      const worker = await eventually(async () => readFile(workerReady, 'utf8').then(JSON.parse).catch(() => undefined));
      const launch = JSON.parse(await readFile(ready, 'utf8'));
      assert.equal(launch.job_id, jobId);
      assert.equal(launch.launch_token, token);
      assert.equal(launch.worker_pid, worker.worker);
      assert.equal(launch.assigned_before_resume, true);
      assert.equal(launch.breakaway_allowed, false);
      assert.equal(launch.silent_breakaway_allowed, false);
      assert.equal(worker.argument, argument);
      await writeFile(stop, '');
      const [code] = await completion;
      assert.equal(code, 0, stderr);
      const stopped = JSON.parse(await readFile(receipt, 'utf8'));
      assert.equal(stopped.launch_token, token);
      assert.equal(stopped.terminated_by, 'cancel');
      assert.ok(stopped.total_processes >= 2);
      assert.equal(stopped.active_processes, 0);
      assert.equal(stopped.process_ids_in_list, 0);
      assert.equal(stopped.job_empty_verified, true);
      for (const pid of [worker.worker, worker.child]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      if (supervisor.exitCode === null && supervisor.signalCode === null) await writeFile(stop, '');
      await completion;
    }
  });

test('a detached Windows Relay worker survives its caller and publishes the verified result',
  { skip: process.platform !== 'win32' }, async t => {
    const { env, root } = await createTempHomes(t, 'AgentDeck durable fixture ');
    const install = await installRuntime(process.execPath, env.AGENTDECK_HOME);
    const worker = join(root, 'long running worker.cjs');
    const submitter = join(root, 'submit Relay job.cjs');
    const marker = join(root, 'worker.json');
    const modulePath = resolve(env.AGENTDECK_HOME, 'runtime', 'releases', install.release, 'dist', 'runtime', 'relay', 'windows-jobs.js');
    await writeFile(worker, [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'process.stdin.setEncoding("utf8");',
      'let input = "";',
      'process.stdin.on("data", chunk => { input += chunk; });',
      'process.stdin.on("end", () => {',
      '  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });',
      '  child.once("spawn", () => writeFileSync(process.argv[2], JSON.stringify({',
      '    pid: process.pid, child: child.pid, input, parent: process.env.AGENTDECK_PARENT_SESSION_ID,',
      '    provider: process.env.AGENTDECK_PARENT_PROVIDER, jobId: process.env.AGENTDECK_RELAY_JOB_ID,',
      '  })));',
      '});',
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    await writeFile(submitter, [
      `const { DurableWindowsJobs } = require(${JSON.stringify(modulePath)});`,
      'const [workspace, worker, marker, timeout] = process.argv.slice(2);',
      'new DurableWindowsJobs().submit({ provider: "codex", workspace, executable: process.execPath, args: [worker, marker],',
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
      assert.equal(running.supervisor, 'windows-job-object');
      assert.equal(running.parentProvider, 'claude');
      assert.doesNotThrow(() => process.kill(observed.pid, 0));
      await writeFile(stop, '');
      const ended = await finished(run);
      assert.deepEqual([ended.status, ended.quiescence.state], ['cancelled', 'verified_stopped']);
      assert.doesNotMatch(JSON.stringify(ended), /fixture input|long running worker/);
      assert.equal((await fleet.readRelayJobs())[0].status, 'cancelled');
      await assert.rejects(readFile(join(run, 'stdin')), { code: 'ENOENT' });
      await assert.rejects(readFile(join(run, 'launch.json')), { code: 'ENOENT' });
      for (const pid of [observed.pid, observed.child]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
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
  });
