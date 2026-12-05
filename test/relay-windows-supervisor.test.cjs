const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { readFile, stat, writeFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { relayLaunchTokenEnv } = require('../dist/runtime/child-environment');
const { hash } = require('../dist/runtime/files');
const { installRuntime, launcherPath } = require('../dist/runtime/install');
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
      'child.once("spawn", () => writeFileSync(process.argv[2], JSON.stringify({ worker: process.pid, child: child.pid, argument: process.argv[3], hasLaunchToken: "AGENTDECK_RELAY_LAUNCH_TOKEN" in process.env })));',
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const token = randomUUID();
    const jobId = 'c'.repeat(16);
    const argument = 'space " quote and trailing slash \\';
    const supervisor = spawn(compiled.path, [
      '--job-id', jobId, '--ready-file', ready, '--receipt-file', receipt,
      '--stop-file', stop, '--cwd', root, '--parent-pid', String(process.pid),
      '--', process.execPath, script, workerReady, argument,
    ], { env: { ...env, [relayLaunchTokenEnv]: token }, windowsHide: true, timeout: 20_000, stdio: ['ignore', 'ignore', 'pipe'] });
    const completion = once(supervisor, 'close');
    let stderr = '';
    supervisor.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    try {
      const worker = await eventually(async () => readFile(workerReady, 'utf8').then(JSON.parse).catch(() => undefined));
      const launch = JSON.parse(await readFile(ready, 'utf8'));
      assert.equal(launch.job_id, jobId);
      assert.equal(launch.launch_token_hash, hash(token));
      assert.ok(!JSON.stringify(launch).includes(token));
      assert.equal(worker.hasLaunchToken, false);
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
