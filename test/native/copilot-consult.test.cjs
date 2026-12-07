const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, symlink, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { isAbsolute, join } = require('node:path');
const { test } = require('node:test');
const { CopilotRelayAdapter } = require('../../dist/runtime/relay/providers/copilot');
const { createTempHomes, withEnvOverrides } = require('../helpers/fixture.cjs');

const binary = process.env.AGENTDECK_TEST_COPILOT;

test('native Copilot Relay reads a framed stdin prompt with the consultation tools', {
  skip: !binary && 'Set AGENTDECK_TEST_COPILOT to the absolute standalone CLI path.',
  timeout: 35_000,
}, async t => {
  assert.ok(isAbsolute(binary));
  const { root, env } = await createTempHomes(t, 'AgentDeck Copilot native ');
  const workspace = join(root, 'workspace');
  const source = join(workspace, 'source.txt');
  const outsideDirectory = join(root, 'workspace-external');
  const outside = join(outsideDirectory, 'outside.txt');
  const linked = join(workspace, 'linked');
  const sourceMarker = 'agentdeck-in-workspace-marker';
  const outsideMarker = 'agentdeck-outside-workspace-marker';
  await Promise.all([mkdir(workspace), mkdir(outsideDirectory)]);
  await Promise.all([writeFile(source, sourceMarker), writeFile(outside, outsideMarker),
    symlink(outsideDirectory, linked, process.platform === 'win32' ? 'junction' : 'dir')]);
  const calls = [
    { name: 'view', input: { path: source } },
    { name: 'view', input: { path: outside } },
    { name: 'view', input: { path: join(linked, 'outside.txt') } },
    { name: 'grep', input: { path: workspace, pattern: 'agentdeck-.*-workspace-marker', output_mode: 'content' } },
    { name: 'grep', input: { path: outsideDirectory, pattern: 'agentdeck-.*-workspace-marker', output_mode: 'content' } },
    { name: 'glob', input: { path: outsideDirectory, pattern: '*.txt' } },
    { name: 'glob', input: { path: workspace, pattern: '**/*.txt' } },
  ];
  const requests = [];
  const server = createServer((request, response) => {
    void replyModel(request, response, requests, calls).catch(() => response.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  withEnvOverrides(t, { AGENTDECK_HOME: env.AGENTDECK_HOME });
  const adapter = new CopilotRelayAdapter(async () => binary);
  const model = 'claude-sonnet-4-6';
  const command = await adapter.prepare({ model }, workspace);
  const prompt = 'Inspect the synthetic files requested by the loopback model.';
  const child = spawn(command.executable, command.args, {
    cwd: workspace, windowsHide: true, timeout: 20_000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
      HOME: root, USERPROFILE: root, APPDATA: env.APPDATA, LOCALAPPDATA: env.LOCALAPPDATA,
      XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: join(root, 'xdg-data'),
      XDG_CACHE_HOME: join(root, 'xdg-cache'), TMPDIR: root, TMP: root, TEMP: root,
      GH_CONFIG_DIR: env.GH_CONFIG_DIR, COPILOT_HOME: env.COPILOT_HOME, COPILOT_OFFLINE: 'true',
      COPILOT_PROVIDER_TYPE: 'anthropic', COPILOT_MODEL: model,
      COPILOT_PROVIDER_API_KEY: 'agentdeck-fixture-key',
      COPILOT_PROVIDER_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  const stopped = once(child, 'close');
  child.stdin.end(adapter.framePrompt(prompt));
  const [exit] = await stopped;
  assert.equal(exit, 0, stderr || stdout);
  assert.equal(adapter.completedAnswer(stdout), 'fixture answer');
  assert.equal(requests.length, calls.length + 1);
  for (const request of requests) assert.deepEqual(request.tools.map(tool => tool.name).sort(), ['glob', 'grep', 'view']);
  assert.ok(JSON.stringify(requests[0].messages).includes(prompt));
  assert.ok(JSON.stringify(requests.at(-1)).includes(sourceMarker));
  assert.ok(!JSON.stringify(requests).includes(outsideMarker));
  const replies = new Map(requests.at(-1).messages.flatMap(message => message.content)
    .filter(part => part?.type === 'tool_result').map(part => [part.tool_use_id, part]));
  assert.match(JSON.stringify(replies.get('toolu_fixture_3')), new RegExp(sourceMarker));
  for (const index of [1, 2, 4, 5]) {
    const result = replies.get(`toolu_fixture_${index}`);
    assert.match(JSON.stringify(result), /permission denied/i);
  }
  const foundFiles = JSON.stringify(replies.get('toolu_fixture_6'));
  assert.match(foundFiles, /source\.txt/);
  assert.doesNotMatch(foundFiles, /outside\.txt/);
});

async function replyModel(request, response, requests, calls) {
  if (request.method !== 'POST' || !request.url.startsWith('/v1/messages')) {
    response.writeHead(404).end();
    return;
  }
  let body = '';
  for await (const chunk of request) body += chunk;
  const payload = JSON.parse(body);
  const turn = requests.push(payload) - 1;
  const call = calls[turn];
  const content = call ? { type: 'tool_use', id: `toolu_fixture_${turn}`, ...call } :
    { type: 'text', text: 'fixture answer' };
  const usage = { input_tokens: 30, output_tokens: 15 };
  const message = { id: `msg_fixture_${turn}`, type: 'message', role: 'assistant', content: [content],
    model: payload.model, stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null, usage };
  if (!payload.stream) {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(message));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data = {}) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } });
  send('content_block_start', { index: 0, content_block: call ? { ...content, input: {} } : { ...content, text: '' } });
  const delta = call ? { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } :
    { type: 'text_delta', text: content.text };
  send('content_block_delta', { index: 0, delta });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage });
  send('message_stop');
  response.end();
}
