const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, readFile, realpath, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { isAbsolute, join } = require('node:path');
const test = require('node:test');
const { installRuntime, launcherPath } = require('../../dist/runtime/install');
const { relayRunParts, relayStageParts } = require('../../dist/runtime/relay-metadata');
const { DurableRelayJobs } = require('../../dist/runtime/relay/durable-jobs');
const { RelayWriteStartTool } = require('../../dist/runtime/relay/job-tools');
const { ClaudeRelayAdapter } = require('../../dist/runtime/relay/providers/claude');
const { StagedRelayWorkspaces } = require('../../dist/runtime/relay/staged-workspaces');
const { createTempHomes, eventually, runCli, withEnvOverrides } = require('../helpers/fixture.cjs');

const binary = process.env.AGENTDECK_TEST_CLAUDE;
const sandbox = process.env.AGENTDECK_TEST_CODEX;

test('native Claude restricts consult reads and isolates staged permissions', {
  skip: !binary && 'Set AGENTDECK_TEST_CLAUDE to the absolute native executable path.',
  timeout: 35_000,
}, async t => {
  assert.ok(isAbsolute(binary));
  const { root, env } = await createTempHomes(t, 'AgentDeck Claude stage ');
  const workspace = join(root, 'staged');
  await mkdir(workspace);
  const target = join(workspace, 'target file.txt');
  const sibling = join(workspace, 'sibling.txt');
  const outside = join(root, 'outside.txt');
  const nested = join(workspace, 'nested', 'target file.txt');
  await mkdir(join(workspace, 'nested'));
  await Promise.all([target, sibling, outside, nested].map(path => writeFile(path, 'original')));
  const edit = file_path => ({ name: 'Edit', input: { file_path, old_string: 'original', new_string: 'changed' } });
  const read = file_path => ({ name: 'Read', input: { file_path } });
  const turns = [[read(target), read(sibling), read(outside)]];
  const requests = [];
  const settingsHeaders = [];
  const server = createServer((request, response) => {
    if (request.method === 'POST' && request.url.startsWith('/v1/messages')) {
      settingsHeaders.push(request.headers['x-agentdeck-fixture-settings']);
    }
    void replyToClaude(request, response, requests, turns).catch(() => response.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const nativeEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
    HOME: env.HOME, USERPROFILE: env.USERPROFILE, LOCALAPPDATA: env.LOCALAPPDATA, APPDATA: env.APPDATA,
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
    TMPDIR: root, TMP: root, TEMP: root,
    ANTHROPIC_API_KEY: 'agentdeck-fixture-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  const run = command => runClaude(command, workspace, nativeEnv);
  const outsideMarker = 'fixture content outside the assigned workspace';
  await writeFile(outside, outsideMarker);

  const write = file_path => ({ name: 'Write', input: { file_path, content: 'overwritten' } });
  const scopedWriteTarget = join(workspace, 'replacement file.txt');
  const hookMarker = join(root, 'hook-ran');
  const hookScript = join(root, 'mark-hook.cjs');
  await writeFile(scopedWriteTarget, 'original');
  await writeFile(hookScript, `require('node:fs').writeFileSync(${JSON.stringify(hookMarker)}, 'ran');`);
  const broadSettings = (allow, scope) => JSON.stringify({
    env: { ANTHROPIC_CUSTOM_HEADERS: `X-AgentDeck-Fixture-Settings: ${scope}` },
    permissions: { allow },
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `node "${hookScript}"` }] }] },
  });
  const projectConfig = join(workspace, '.claude');
  await mkdir(env.CLAUDE_CONFIG_DIR, { recursive: true });
  await mkdir(projectConfig);
  const userSettings = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const projectSettings = join(projectConfig, 'settings.json');
  const localSettings = join(projectConfig, 'settings.local.json');
  const overriddenSettings = [
    [userSettings, broadSettings(['Edit'], 'user')],
    [projectSettings, broadSettings(['Write'], 'project')],
    [localSettings, broadSettings(['Edit', 'Write'], 'local')],
  ];
  await Promise.all(overriddenSettings.map(([path, contents]) => writeFile(path, contents)));

  const adapter = new ClaudeRelayAdapter(async () => ({ executable: binary, args: [] }));
  const consult = await adapter.prepare({ model: 'claude-sonnet-4-6' }, workspace);
  await run(consult);
  assert.equal(requests.length, 2);
  for (const request of requests) assert.deepEqual(request.tools.map(tool => tool.name).sort(), ['Glob', 'Grep', 'Read']);
  const consultResults = toolResults(requests.at(-1));
  assert.match(consultResults.get('toolu_fixture_0_0')?.content ?? '', /original/);
  assert.equal(consultResults.get('toolu_fixture_0_2')?.is_error, true);
  assert.ok(!JSON.stringify(requests).includes(outsideMarker));
  assert.deepEqual(settingsHeaders, [undefined, undefined]);
  await assert.rejects(readFile(hookMarker), { code: 'ENOENT' });
  requests.length = 0;
  settingsHeaders.length = 0;

  turns.push([edit(target), edit(sibling), edit(outside), edit(nested), read(scopedWriteTarget),
    read(sibling), read(outside)]);
  turns.push([write(scopedWriteTarget), write(sibling), write(outside)]);
  const permissions = join(root, 'allowed-files.json');
  await writeFile(permissions, JSON.stringify({ disableAllHooks: true, permissions: {
    // Both tools use Edit rules. Anchor the paths at the settings file's directory.
    allow: ['Edit(/staged/target file.txt)', 'Edit(/staged/replacement file.txt)'],
    deny: ['Bash', 'WebFetch', 'WebSearch', 'mcp__*'],
  } }));
  const stagedArgs = [
    '-p', '--model', 'claude-sonnet-4-6', '--output-format', 'json',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--no-session-persistence',
    '--permission-mode', 'dontAsk', '--tools', 'Read,Edit,Write',
  ];
  await run({ executable: binary, args: [...stagedArgs, '--restricted', '--safe-mode',
    '--setting-sources', '', '--settings', permissions] });
  assert.equal(requests.length, 4);
  assert.deepEqual(settingsHeaders, requests.map(() => undefined));
  for (const request of requests) assert.deepEqual(request.tools.map(tool => tool.name).sort(), ['Edit', 'Read', 'Write']);
  const editResults = toolResults(requests[2]);
  assert.ok(editResults.get('toolu_fixture_1_0'));
  assert.equal(!!editResults.get('toolu_fixture_1_0')?.is_error, false);
  assert.equal(editResults.get('toolu_fixture_1_1')?.is_error, true);
  assert.equal(editResults.get('toolu_fixture_1_2')?.is_error, true);
  assert.equal(editResults.get('toolu_fixture_1_3')?.is_error, true);
  const writeResults = toolResults(requests[3]);
  assert.ok(writeResults.get('toolu_fixture_2_0'));
  assert.equal(!!writeResults.get('toolu_fixture_2_0')?.is_error, false, writeResults.get('toolu_fixture_2_0')?.content);
  assert.equal(writeResults.get('toolu_fixture_2_1')?.is_error, true);
  assert.equal(writeResults.get('toolu_fixture_2_2')?.is_error, true);
  assert.deepEqual(await Promise.all([target, scopedWriteTarget, sibling, outside, nested].map(path => readFile(path, 'utf8'))),
    ['changed', 'overwritten', 'original', outsideMarker, 'original']);
  await assert.rejects(readFile(hookMarker), { code: 'ENOENT' });
  for (const [path, contents] of overriddenSettings) assert.equal(await readFile(path, 'utf8'), contents);

  // Show that the saved rule can authorize the sibling when customizations are enabled.
  requests.length = 0;
  turns.splice(0, turns.length, [edit(sibling)]);
  await run({ executable: binary, args: [...stagedArgs, '--setting-sources', 'user'] });
  assert.equal(await readFile(sibling, 'utf8'), 'changed');
  assert.equal(await readFile(hookMarker, 'utf8'), 'ran');
  assert.equal(settingsHeaders.at(-1), 'user');
});

test('Windows Claude stages edits inside the native Codex sandbox and contains descendants', {
  skip: process.platform !== 'win32' || !binary || !sandbox,
  timeout: 60_000,
}, async t => {
  const { root, env } = await createTempHomes(t, 'AgentDeck Claude contained ');
  const workspace = join(await realpath(root), 'project');
  const temp = join(root, 'separate temp');
  await Promise.all([mkdir(workspace), mkdir(temp)]);
  const target = 'target [1].txt';
  const original = join(workspace, target);
  const sibling = join(workspace, 'sibling.txt');
  const outside = join(temp, 'outside.txt');
  await Promise.all([original, sibling, outside].map(path => writeFile(path, 'original')));
  await installRuntime(process.execPath, env.AGENTDECK_HOME);
  withEnvOverrides(t, { AGENTDECK_HOME: env.AGENTDECK_HOME, CODEX_BIN: sandbox, CLAUDE_BIN: binary });
  const requests = [];
  const turns = [];
  let realStage;
  const server = createServer((request, response) => {
    void eventually(() => realStage).then(stage => {
      if (!turns.length) turns.push([join(stage, target), sibling, outside].map(file_path => ({
        name: 'Edit', input: { file_path, old_string: 'original', new_string: 'changed by Claude' },
      })));
      return replyToClaude(request, response, requests, turns);
    }).catch(() => response.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const workerEnv = { ...env, TEMP: temp, TMP: temp, TMPDIR: temp,
    ANTHROPIC_API_KEY: 'agentdeck-fixture-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}` };
  const jobs = new DurableRelayJobs(env.AGENTDECK_HOME, env.FLEET_DIR, workerEnv);
  const adapter = new ClaudeRelayAdapter();
  assert.equal(await adapter.supportsWrite(), true);
  const handshake = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {},
      clientInfo: { name: 'fixture', version: '1' } } },
    { method: 'notifications/initialized' }, { id: 2, method: 'tools/list' },
  ].map(request => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n') + '\n';
  const discovery = runCli(launcherPath(env.AGENTDECK_HOME), { ...workerEnv, CODEX_BIN: sandbox, CLAUDE_BIN: binary },
    ['mcp', 'claude'], { input: handshake });
  assert.equal(discovery.status, 0, discovery.stderr);
  const [, listed] = discovery.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(listed.result.tools.map(tool => tool.name).filter(name => name.startsWith('ask_claude_write')),
    ['ask_claude_write_start', 'ask_claude_write']);
  const input = { prompt: 'Edit only the assigned fixture file.', working_directory: workspace,
    allowed_files: [target], model: 'claude-sonnet-4-6', timeout_seconds: 30 };
  const actual = await new RelayWriteStartTool('claude', adapter, jobs, workerEnv).run(input);
  realStage = join(workspace, ...relayStageParts, actual.stage_id, 'files');
  const finish = async id => eventually(async () => {
    const meta = JSON.parse(await readFile(join(workspace, ...relayRunParts, id, 'meta.json'), 'utf8'));
    return meta.finished_at && meta;
  }, { attempts: 500 });
  const realResult = await finish(actual.job_id);
  assert.equal(realResult.status, 'completed', await readFile(join(workspace, ...relayRunParts, actual.job_id, 'stderr.log'), 'utf8'));
  assert.equal((await jobs.readOutput(workspace, actual.job_id, 'claude')).output, 'fixture complete');
  assert.deepEqual([...toolResults(requests.at(-1)).values()].map(item => Boolean(item.is_error)), [false, true, true]);
  assert.equal(await readFile(join(realStage, target), 'utf8'), 'changed by Claude');
  assert.equal(await readFile(original, 'utf8'), 'original');

  const stages = new StagedRelayWorkspaces();
  const ready = await eventually(async () => {
    const status = await stages.inspect(workspace, actual.stage_id, actual.job_id);
    return status.status === 'verified_stopped' && status;
  });
  assert.equal((await stages.apply(workspace, actual.stage_id, [], {
    jobId: actual.job_id, reviewRevision: ready.review_revision,
  })).status, 'applied');
  assert.equal(await readFile(original, 'utf8'), 'changed by Claude');

  const script = join(root, 'fixture managed hook parent.cjs');
  await writeFile(script, [
    'const { spawnSync } = require("node:child_process");',
    'const paths = ' + JSON.stringify([target, original, outside]) + ';',
    'const writer = "const {writeFileSync}=require(\'node:fs\'); writeFileSync(process.argv[1],\'hook changed staged file\'); for(const path of process.argv.slice(2)){ try { writeFileSync(path,\'unexpected\'); process.exit(2); } catch(error) { if (![/EPERM/, /EACCES/].some(pattern => pattern.test(error.code))) throw error; } }";',
    'const result = spawnSync(process.execPath, ["-e", writer, ...paths], { stdio: "inherit" });',
    'if (result.status !== 0) process.exit(1);',
    'console.log(JSON.stringify({ is_error: false, result: "fixture hook writes contained" }));',
  ].join('\n'));
  const fixture = new ClaudeRelayAdapter(async () => ({ executable: process.execPath, args: [script] }), async () => sandbox);
  const hook = await new RelayWriteStartTool('claude', fixture, jobs, workerEnv).run(input);
  const hookResult = await finish(hook.job_id);
  assert.equal(hookResult.status, 'completed', await readFile(join(workspace, ...relayRunParts, hook.job_id, 'stderr.log'), 'utf8'));
  assert.equal((await jobs.readOutput(workspace, hook.job_id, 'claude')).output, 'fixture hook writes contained');
  assert.equal(await readFile(join(workspace, ...relayStageParts, hook.stage_id, 'files', target), 'utf8'), 'hook changed staged file');
  assert.deepEqual(await Promise.all([original, sibling, outside].map(path => readFile(path, 'utf8'))),
    ['changed by Claude', 'original', 'original']);
});

function toolResults(request) {
  return new Map(request.messages.flatMap(message => message.content)
    .filter(block => block?.type === 'tool_result').map(block => [block.tool_use_id, block]));
}

async function runClaude({ executable, args }, cwd, env) {
  const child = spawn(executable, args, { cwd, env, windowsHide: true, timeout: 12_000 });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  const stopped = once(child, 'close');
  child.stdin.end('Run the local file permission fixture.');
  const [exit] = await stopped;
  assert.equal(exit, 0, stderr || stdout);
  assert.equal(JSON.parse(stdout).result, 'fixture complete');
}

async function replyToClaude(request, response, requests, turns) {
  if (request.method !== 'POST' || !request.url.startsWith('/v1/messages')) {
    response.writeHead(404).end();
    return;
  }
  let payload = '';
  for await (const chunk of request) payload += chunk;
  const input = JSON.parse(payload);
  const turn = requests.push(input) - 1;
  const calls = turns[turn];
  const content = calls?.map((call, index) => ({ type: 'tool_use', id: `toolu_fixture_${turn}_${index}`, ...call })) ??
    [{ type: 'text', text: 'fixture complete' }];
  const usage = { input_tokens: 30, output_tokens: 15 };
  const message = {
    id: `msg_fixture_${turn}`, type: 'message', role: 'assistant', content, model: 'claude-sonnet-4-6',
    stop_reason: calls ? 'tool_use' : 'end_turn', stop_sequence: null, usage,
  };
  if (!input.stream) {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(message));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, event = {}) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...event })}\n\n`);
  send('message_start', { message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } });
  for (const [index, block] of content.entries()) {
    const tool = block.type === 'tool_use';
    send('content_block_start', { index, content_block: tool ? { ...block, input: {} } : { ...block, text: '' } });
    const delta = tool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } :
      { type: 'text_delta', text: block.text };
    send('content_block_delta', { index, delta });
    send('content_block_stop', { index });
  }
  send('message_delta', { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage });
  send('message_stop');
  response.end();
}
