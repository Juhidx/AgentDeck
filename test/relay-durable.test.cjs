const assert = require('node:assert/strict');
const { readFile, writeFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { readAlerts, updateAlertSettings } = require('../dist/runtime/alerts/store');
const { installRuntime } = require('../dist/runtime/install');
const { PosixWorkerSupervisor } = require('../dist/runtime/relay/posix-worker');
const { FleetJobReader } = require('../dist/runtime/sources/fleet');
const { createTempHomes, eventually, preloadLauncher, runCli } = require('./helpers/fixture.cjs');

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
    assert.equal(running.supervisor, process.platform === 'win32' ? 'windows-job-object' : 'posix-pgid');
    assert.equal(running.parentProvider, 'claude');
    assert.doesNotThrow(() => process.kill(observed.pid, 0));
    if (process.platform !== 'win32') {
      assert.equal((await readMetadata(run)).worker.process_group_id, observed.pid);
      assert.doesNotThrow(() => process.kill(-observed.pid, 0));
    }
    await writeFile(stop, '');
    const ended = await finished(run);
    assert.deepEqual([ended.status, ended.quiescence.state], ['cancelled', 'verified_stopped']);
    if (process.platform !== 'win32') assert.equal(ended.quiescence.scope, 'process_group');
    assert.doesNotMatch(JSON.stringify(ended), /fixture input|long running worker/);
    assert.equal((await fleet.readRelayJobs())[0].status, 'cancelled');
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
    'child.execFile = (executable, args, options, callback) => {',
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
