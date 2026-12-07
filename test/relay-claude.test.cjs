const assert = require('node:assert/strict');
const { mkdir, readFile, realpath, writeFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { installRuntime } = require('../dist/runtime/install');
const { ClaudeRelayAdapter } = require('../dist/runtime/relay/providers/claude');
const { RelayCancelTool, RelayStartTool } = require('../dist/runtime/relay/job-tools');
const { RelayStatusTool } = require('../dist/runtime/relay/status');
const { FleetJobReader } = require('../dist/runtime/sources/fleet');
const { createTempHomes, eventually, withEnvOverrides } = require('./helpers/fixture.cjs');

test('Claude checks the explicit override and resolves the native Windows npm entry', async t => {
  const { root } = await createTempHomes(t, 'AgentDeck Claude tools ');
  withEnvOverrides(t, { CLAUDE_BIN: `  ${process.execPath}  `, PATH: root, HOME: root, USERPROFILE: root });
  const adapter = new ClaudeRelayAdapter();
  await assert.rejects(adapter.prepare({ model: '--unsafe' }), /Invalid Relay model or reasoning effort/);
  assert.equal(adapter.completedAnswer('{"result":"usable","is_error":{}}'), 'usable');
  assert.equal(adapter.completedAnswer('{"result":"unusable","is_error":{"status":1}}'), undefined);
  assert.equal((await adapter.prepare({})).executable, await realpath(process.execPath));
  process.env.CLAUDE_BIN = join(root, 'missing claude');
  await assert.rejects(adapter.prepare({}), /CLAUDE_BIN must point to an executable Claude binary/);
  if (process.platform !== 'win32') return;
  delete process.env.CLAUDE_BIN;
  const directory = join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
  await mkdir(directory, { recursive: true });
  const native = join(directory, 'claude.exe');
  await writeFile(native, 'Discovery fixture. Do not execute.');
  await writeFile(join(dirname(directory), 'cli.js'), 'Discovery fixture. Do not execute.');
  await writeFile(join(root, 'claude.cmd'), '@exit /b 99\r\n');
  assert.equal((await adapter.prepare({})).executable, native);
});

test('durable Claude consults preserve stdin and publish only a usable redacted answer', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck Claude Relay fixture ');
  const install = await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const windows = process.platform === 'win32';
  const fixture = windows ? join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js') :
    join(root, 'Claude CLI fixture.cjs');
  if (windows) {
    await mkdir(dirname(fixture), { recursive: true });
    withEnvOverrides(t, { PATH: root, CLAUDE_BIN: ' ', HOME: root, USERPROFILE: root });
    await writeFile(join(root, 'claude.cmd'), '@exit /b 99\r\n');
  }
  const secret = 'sk-fixture_claude_123456789';
  await writeFile(fixture, [
    'const { readFileSync, writeFileSync } = require("node:fs");',
    'const input = readFileSync(0, "utf8");',
    'if (input === "hold") { writeFileSync("ready", "ready"); setInterval(() => {}, 1000); }',
    'else if (input === "provider error") console.log(JSON.stringify({ is_error: true, result: "raw failure" }));',
    'else if (input === "invalid envelope") console.log("invalid");',
    'else {',
    '  writeFileSync("invocation.json", JSON.stringify({ input, args: process.argv.slice(2) }));',
    `  console.log(JSON.stringify({ type: "result", is_error: false, result: "Claude answer ${secret}", private_metadata: "not-an-answer" }));`,
    '}',
  ].join('\n'));

  const installed = join(env.AGENTDECK_HOME, 'runtime', 'releases', install.release, 'dist', 'runtime', 'relay');
  const { DurableRelayJobs: InstalledJobs } = require(join(installed, 'durable-jobs.js'));
  const jobs = new InstalledJobs(env.AGENTDECK_HOME, env.FLEET_DIR, env);
  const adapter = windows ? new ClaudeRelayAdapter() :
    new ClaudeRelayAdapter(async () => ({ executable: process.execPath, args: [fixture] }));
  const start = new RelayStartTool('claude', adapter, jobs, () => root, env);
  const status = new RelayStatusTool('claude', new FleetJobReader(env.FLEET_DIR), () => root, jobs);
  const finished = id => eventually(async () => {
    const job = await status.run({ job_id: id });
    return job.finishedAt && job;
  });
  const prompt = 'Keep "-literal" on stdin.\nSecond line.';
  const { job_id: good } = await start.run({ prompt, model: 'sonnet', reasoning_effort: 'max' });
  assert.equal((await finished(good)).status, 'completed');
  const invocation = JSON.parse(await readFile(join(root, 'invocation.json'), 'utf8'));
  assert.equal(invocation.input, prompt);
  assert.deepEqual(invocation.args, ['-p', '--output-format', 'json', '--safe-mode', '--restricted', '--no-session-persistence',
    '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep', '--disallowedTools', 'mcp__*',
    '--permission-mode', 'dontAsk', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--append-system-prompt', 'Use only your own tools for the assigned task. Do not delegate.',
    '--model', 'sonnet', '--effort', 'max']);
  const result = await status.run({ job_id: good, include_output: true });
  assert.equal(result.output, 'Claude answer [redacted]');
  assert.equal(result.output_truncated, false);
  const storedPath = id => join(root, '.worker-state', 'durable-jobs', 'runs', id);
  const saved = await readFile(join(storedPath(good), 'result.json'), 'utf8');
  assert.doesNotMatch(saved, /sk-fixture|private_metadata/);

  for (const prompt of ['provider error', 'invalid envelope']) {
    const { job_id: id } = await start.run({ prompt });
    assert.equal((await finished(id)).status, 'failed');
    const { quiescence, result_issue: issue } = JSON.parse(await readFile(join(storedPath(id), 'meta.json'), 'utf8'));
    assert.equal(quiescence.state, 'verified_stopped');
    assert.equal(issue, 'unusable_provider_answer');
    assert.equal(Object.hasOwn(await status.run({ job_id: id, include_output: true }), 'output'), false);
  }

  const cancel = new RelayCancelTool('claude', 'claude', jobs, () => root);
  const { job_id: pending } = await start.run({ prompt: 'hold' });
  try {
    await eventually(() => readFile(join(root, 'ready'), 'utf8').catch(() => undefined));
    assert.deepEqual(await cancel.run({ job_id: pending }), { job_id: pending, cancellation_requested: true });
    assert.equal((await finished(pending)).status, 'cancelled');
  } finally {
    await cancel.run({ job_id: pending });
    await finished(pending);
  }
});
