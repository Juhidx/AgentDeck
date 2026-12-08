const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtemp, readdir, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const { parseArgs } = require('node:util');
const { cleanupOptions, fixtureEnvironment, runCli } = require('../test/helpers/fixture.cjs');
const { extractVsix } = require('./extract-vsix.cjs');

const warmInvocations = 20;
const targetMs = 150;
const beatPayload = (event, toolId) => ({
  hook_event_name: event, session_id: 'benchmark-session', tool_use_id: toolId,
});
const beats = [
  { provider: 'codex', event: 'PostToolUse', input: beatPayload },
  { provider: 'claude', event: 'PostToolUse', input: beatPayload },
  { provider: 'cursor', event: 'postToolUse', input: beatPayload },
  { provider: 'kimi', event: 'PostToolUse', input: beatPayload },
  {
    provider: 'antigravity', event: 'PostToolUse', stdout: '{}',
    input: (event, id) => ({
      hookEventName: event, conversationId: 'benchmark-session', toolCall: { id },
    }),
  },
];

function measure(command, args, env, input, stdout, label) {
  const start = performance.now();
  const child = spawnSync(command, args, {
    env, input, encoding: 'utf8', windowsHide: true, timeout: 8000,
  });
  const elapsed = performance.now() - start;
  assert.ifError(child.error);
  assert.equal(child.status, 0, label);
  assert.equal(child.stderr, '', label);
  assert.equal(child.stdout.trim(), stdout, label);
  return elapsed;
}

async function codexWrapper(launcher, env) {
  const child = runCli(launcher, env, ['hooks', 'apply', 'codex']);
  assert.equal(child.status, 0, child.stderr);
  const { hooks } = JSON.parse(await readFile(join(env.CODEX_HOME, 'hooks.json'), 'utf8'));
  const { commandWindows } = hooks.PostToolUse[0].hooks[0];
  assert.equal(typeof commandWindows, 'string');
  const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return [shell, ['-NoProfile', '-NonInteractive', '-Command', commandWindows]];
}

async function benchmark(root, cli, beat, wrapper = false) {
  const { provider, event, input, stdout = '' } = beat;
  const transport = wrapper ? 'powershell' : 'node';
  const env = fixtureEnvironment(join(root, `${provider}-${transport}`));
  const installation = runCli(cli, env, ['runtime', 'install']);
  assert.equal(installation.status, 0, installation.stderr);
  const { release } = JSON.parse(installation.stdout);
  const installed = join(env.AGENTDECK_HOME, 'runtime', 'releases', release, 'dist', 'runtime');
  assert.ok((await readdir(installed)).includes('hook-dispatch.js'), 'The installed release must contain the hook dispatcher.');
  const launcher = join(env.AGENTDECK_HOME, 'launcher.cjs');
  const [command, args] = wrapper
    ? await codexWrapper(launcher, env)
    : [process.execPath, [launcher, 'hook', provider, event]];
  const samples = Array.from({ length: warmInvocations + 1 }, (_, index) =>
    measure(command, args, env, JSON.stringify(input(event, `call-${index}`)), stdout, `${provider} ${transport}`));

  const eventDir = join(env.AGENTDECK_HOME, 'events');
  const files = (await readdir(eventDir)).filter(file => file.endsWith('.json'));
  assert.equal(files.length, samples.length, `${provider} ${transport} must persist every beat`);
  for (const file of files) {
    const recorded = JSON.parse(await readFile(join(eventDir, file), 'utf8'));
    assert.equal(recorded.provider, provider);
    assert.equal(recorded.sourceEvent, event);
    assert.equal(recorded.kind, 'agent.active');
    assert.equal(recorded.sessionId, 'benchmark-session');
  }
  const [cold, ...warm] = samples;
  warm.sort((left, right) => left - right);
  const median = (warm[Math.floor((warm.length - 1) / 2)] + warm[Math.floor(warm.length / 2)]) / 2;
  return { provider, transport, cold, median };
}

async function main() {
  const { values } = parseArgs({ options: { vsix: { type: 'boolean' } } });
  const root = await mkdtemp(join(tmpdir(), 'AgentDeck hook benchmark '));
  try {
    const dist = join(__dirname, '..', 'dist');
    let cli = join(dist, 'runtime', 'cli.js');
    if (values.vsix) {
      const extension = join(root, 'extension');
      await extractVsix(join(dist, 'agentdeck.vsix'), extension);
      cli = join(extension, 'dist', 'runtime', 'cli.js');
    }
    const results = [];
    for (const beat of beats) results.push(await benchmark(root, cli, beat));
    if (process.platform === 'win32') results.push(await benchmark(root, cli, beats[0], true));
    const distribution = values.vsix ? 'VSIX' : 'standalone';
    console.log(`${process.platform} ${process.arch}, Node ${process.versions.node}, ${distribution}, ${warmInvocations} warm runs per row`);
    console.table(results.map(({ provider, transport, cold, median }) => ({
      provider, transport, 'first run (ms)': cold.toFixed(1), 'warm median (ms)': median.toFixed(1),
    })));
    const overTarget = results.filter(result => result.transport === 'node' && result.median >= targetMs);
    if (overTarget.length) {
      throw new Error(`Node launcher median must be below ${targetMs} ms: ${overTarget.map(result => result.provider).join(', ')}.`);
    }
  } finally {
    await rm(root, cleanupOptions);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
