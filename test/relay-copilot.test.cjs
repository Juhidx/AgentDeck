const assert = require('node:assert/strict');
const { mkdir, readFile, realpath, writeFile } = require('node:fs/promises');
const { delimiter, join } = require('node:path');
const { test } = require('node:test');
const { installRuntime } = require('../dist/runtime/install');
const { RelayConsultTool } = require('../dist/runtime/relay/consult');
const { RelayCancelTool, RelayStartTool } = require('../dist/runtime/relay/job-tools');
const { CopilotRelayAdapter } = require('../dist/runtime/relay/providers/copilot');
const { RelayStatusTool } = require('../dist/runtime/relay/status');
const { FleetJobReader } = require('../dist/runtime/sources/fleet');
const { createTempHomes, eventually, withEnvOverrides } = require('./helpers/fixture.cjs');

const guard = "Complete only the assigned task using your own tools. Respect the caller's file scope. " +
  'Do not delegate to another agent or invoke MCP tools. Report changed files and verification honestly.';

test('Copilot honors COPILOT_BIN and resolves a native Windows npm binary without the VS Code shim', async t => {
  const { root } = await createTempHomes(t, 'AgentDeck Copilot discovery ');
  const shim = join(root, 'copilot-shim');
  const packageRoot = join(root, 'npm prefix');
  const localAppData = join(root, 'local app data');
  withEnvOverrides(t, {
    COPILOT_BIN: process.execPath, LOCALAPPDATA: localAppData,
    PATH: [shim, packageRoot].join(delimiter),
  });
  const adapter = new CopilotRelayAdapter();
  assert.equal((await adapter.prepare({})).executable, await realpath(process.execPath));
  process.env.COPILOT_BIN = join(root, 'missing copilot');
  await assert.rejects(adapter.prepare({}), /COPILOT_BIN must point to an executable Copilot binary/);
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) return;
  delete process.env.COPILOT_BIN;
  const nativePackage = join(packageRoot, 'node_modules', '@github', `copilot-win32-${process.arch}`);
  await Promise.all([mkdir(nativePackage, { recursive: true }), mkdir(shim, { recursive: true })]);
  const native = join(nativePackage, 'copilot.exe');
  await writeFile(native, 'Discovery fixture. Do not execute.');
  await writeFile(join(shim, 'copilot.exe'), 'VS Code shim fixture. Do not execute.');
  await writeFile(join(packageRoot, 'copilot.cmd'), '@exit /b 99\r\n');
  assert.equal((await adapter.prepare({})).executable, native);
});

test('Copilot durable consults frame stdin, enforce the byte cap, and return a bounded answer', async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck Copilot Relay fixture ');
  const install = await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const fixture = join(root, 'Copilot CLI fixture.cjs');
  await writeFile(fixture, [
    'const { readFileSync, writeFileSync } = require("node:fs");',
    'const input = readFileSync(0, "utf8");',
    'if (input.includes("fixture no answer")) console.log("\\x1b[0m");',
    'else if (input.includes("fixture hold")) { writeFileSync("ready", "ready"); setInterval(() => {}, 1000); }',
    'else {',
    '  writeFileSync("invocation.json", JSON.stringify({ input, args: process.argv.slice(2) }));',
    '  console.log("Copilot answer ghp_fixture123456789012345");',
    '}',
  ].join('\n'));
  const installed = join(env.AGENTDECK_HOME, 'runtime', 'releases', install.release, 'dist', 'runtime', 'relay');
  const { DurableRelayJobs } = require(join(installed, 'durable-jobs.js'));
  const jobs = new DurableRelayJobs(env.AGENTDECK_HOME, env.FLEET_DIR, env);
  const copilot = new CopilotRelayAdapter(async () => process.execPath);
  const adapter = {
    provider: copilot.provider, reasoningEfforts: copilot.reasoningEfforts, maxPromptBytes: copilot.maxPromptBytes,
    framePrompt: prompt => copilot.framePrompt(prompt),
    prepare: async options => {
      const command = await copilot.prepare(options);
      return { ...command, args: [fixture, ...command.args] };
    },
  };
  const start = new RelayStartTool('copilot', adapter, jobs, () => root, env);
  const status = new RelayStatusTool('copilot', new FleetJobReader(env.FLEET_DIR), () => root, jobs);
  const consult = new RelayConsultTool('copilot', start, status, () => root);
  const finished = id => eventually(async () => {
    const job = await status.run({ job_id: id });
    return job.finishedAt && job;
  });
  const lead = 'Literal "-flags" must stay on stdin.\n';
  const prompt = lead.padEnd(copilot.maxPromptBytes, 'x');
  assert.equal(Buffer.byteLength(copilot.framePrompt(prompt)), 200_000);
  await assert.rejects(start.run({ prompt: prompt + 'x' }), /UTF-8 bytes/);
  const answer = await consult.run({ prompt, model: 'auto', reasoning_effort: 'high', working_directory: root },
    new AbortController().signal);
  assert.equal(answer.status, 'completed');
  assert.equal(answer.output, 'Copilot answer [redacted]');
  const invocation = JSON.parse(await readFile(join(root, 'invocation.json'), 'utf8'));
  assert.equal(invocation.input, `${guard}\n\n---\n${prompt}\n---\n\n${guard}`);
  assert.deepEqual(invocation.args, ['--silent', '--no-color', '--no-ask-user', '--stream', 'off', '--no-auto-update',
    '--no-custom-instructions', '--disable-builtin-mcps', '--available-tools=view,glob,grep',
    '--deny-tool=write', '--deny-tool=shell', '--deny-tool=url', '--deny-tool=memory',
    '--disable-mcp-server', 'agy', '--disable-mcp-server', 'codex', '--disable-mcp-server', 'claude',
    '--disable-mcp-server', 'copilot', '--disable-mcp-server', 'kimi', '--model', 'auto', '--reasoning-effort', 'high']);
  const { job_id: empty } = await start.run({ prompt: 'fixture no answer' });
  assert.equal((await finished(empty)).status, 'failed');
  assert.equal(Object.hasOwn(await status.run({ job_id: empty, include_output: true }), 'output'), false);

  const cancel = new RelayCancelTool('copilot', 'copilot', jobs, () => root);
  const request = { prompt: 'fixture hold', idempotency_key: 'wait-fixture' };
  const { job_id: pending } = await start.run(request);
  const controller = new AbortController();
  const waiting = assert.rejects(consult.run(request, controller.signal), { name: 'AbortError' });
  try {
    await eventually(() => readFile(join(root, 'ready'), 'utf8').catch(() => undefined));
    controller.abort();
    await waiting;
    await eventually(async () => (await status.run({ job_id: pending })).status === 'running');
    assert.deepEqual(await cancel.run({ job_id: pending }), { job_id: pending, cancellation_requested: true });
    assert.equal((await finished(pending)).status, 'cancelled');
  } finally {
    controller.abort();
    await cancel.run({ job_id: pending });
    await finished(pending);
    await waiting;
  }
});
