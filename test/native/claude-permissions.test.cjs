const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { isAbsolute, join } = require('node:path');
const test = require('node:test');
const { ClaudeRelayAdapter } = require('../../dist/runtime/relay/providers/claude');
const { createTempHomes } = require('../helpers/fixture.cjs');

const binary = process.env.AGENTDECK_TEST_CLAUDE;

test('native Claude restricts consult reads and approves only scoped fixture edits', {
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
  await Promise.all([target, sibling, outside].map(path => writeFile(path, 'original')));
  const edit = file_path => ({ name: 'Edit', input: { file_path, old_string: 'original', new_string: 'changed' } });
  const read = file_path => ({ name: 'Read', input: { file_path } });
  const turns = [[read(target), read(sibling), read(outside)]];
  const requests = [];
  const server = createServer((request, response) => {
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
  const adapter = new ClaudeRelayAdapter(async () => ({ executable: binary, args: [] }));
  const consult = await adapter.prepare({ model: 'claude-sonnet-4-6' }, workspace);
  await run(consult);
  assert.equal(requests.length, 2);
  for (const request of requests) assert.deepEqual(request.tools.map(tool => tool.name).sort(), ['Glob', 'Grep', 'Read']);
  const consultResults = toolResults(requests.at(-1));
  assert.match(consultResults.get('toolu_fixture_0_0')?.content ?? '', /original/);
  assert.equal(consultResults.get('toolu_fixture_0_2')?.is_error, true);
  assert.ok(!JSON.stringify(requests).includes(outsideMarker));

  requests.length = 0;
  turns.push([edit(target), edit(sibling), edit(outside)]);
  const permissions = join(root, 'allowed-files.json');
  await writeFile(permissions, JSON.stringify({ permissions: { allow: ['Edit(./target file.txt)'] } }));
  await run({ executable: binary, args: [
    '-p', '--model', 'claude-sonnet-4-6', '--output-format', 'json',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--safe-mode', '--restricted', '--no-session-persistence',
    '--permission-mode', 'dontAsk', '--tools', 'Read,Edit',
    '--settings', permissions,
  ] });
  assert.equal(requests.length, 3);
  for (const request of requests) assert.deepEqual(request.tools.map(tool => tool.name).sort(), ['Edit', 'Read']);
  const editResults = toolResults(requests.at(-1));
  assert.ok(editResults.get('toolu_fixture_1_0'));
  assert.equal(!!editResults.get('toolu_fixture_1_0')?.is_error, false);
  assert.equal(editResults.get('toolu_fixture_1_1')?.is_error, true);
  assert.equal(editResults.get('toolu_fixture_1_2')?.is_error, true);
  assert.deepEqual(await Promise.all([target, sibling, outside].map(path => readFile(path, 'utf8'))),
    ['changed', 'original', outsideMarker]);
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
