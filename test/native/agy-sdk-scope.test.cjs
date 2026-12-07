const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, realpath, symlink, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { isAbsolute, join } = require('node:path');
const { test } = require('node:test');
const { createTempHomes } = require('../helpers/fixture.cjs');

const python = process.env.AGENTDECK_TEST_AGY_SDK_PYTHON;

test('Antigravity SDK exposes only the custom workspace reader to the loopback model', {
  skip: !python && 'Set AGENTDECK_TEST_AGY_SDK_PYTHON to the absolute path of a Python with the SDK installed.',
  timeout: 35_000,
}, async t => {
  assert.ok(isAbsolute(python));
  const { root: fixtureRoot, env } = await createTempHomes(t, 'AgentDeck SDK scope ');
  const root = await realpath(fixtureRoot);
  const workspace = join(root, 'workspace');
  const outsideDirectory = join(root, 'workspace-external');
  const scratch = join(root, 'scratch');
  await Promise.all([workspace, outsideDirectory, scratch].map(path => mkdir(path)));
  const assigned = join(workspace, 'assigned.txt');
  const outside = join(outsideDirectory, 'outside.txt');
  const linkedDirectory = join(workspace, 'linked');
  const assignedMarker = 'fixture-assigned-text';
  const outsideMarker = 'fixture-outside-text';
  await Promise.all([writeFile(assigned, assignedMarker), writeFile(outside, outsideMarker),
    symlink(outsideDirectory, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir')]);

  const calls = [assigned, outside, join(linkedDirectory, 'outside.txt')].map(path => ({
    name: 'read_workspace_text', args: { path },
  }));
  calls.push({ name: 'view_file', args: { AbsolutePath: outside } });
  const requests = [];
  const server = createServer((request, response) => {
    void replyToAgy(request, response, requests, calls).catch(() => response.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const child = spawn(python, ['-IB', join(__dirname, 'fixtures', 'agy-sdk-scope.py')], {
    cwd: scratch, windowsHide: true, timeout: 25_000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: root, USERPROFILE: root, APPDATA: env.APPDATA, LOCALAPPDATA: env.LOCALAPPDATA,
      XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: join(root, 'xdg-data'),
      XDG_CACHE_HOME: join(root, 'xdg-cache'), TMPDIR: root, TMP: root, TEMP: root,
      GEMINI_API_KEY: 'agentdeck-fixture-key', GOOGLE_GEMINI_BASE_URL: endpoint,
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  const stopped = once(child, 'close');
  child.stdin.end(JSON.stringify({ endpoint, workspace, dataDirectory: join(root, 'sdk-data') }));
  const [exit] = await stopped;
  assert.equal(exit, 0, stderr || stdout);
  assert.equal(stdout.trim(), 'fixture answer');
  assert.equal(requests.length, 5);
  for (const request of requests) {
    const tools = request.tools.flatMap(tool => tool.functionDeclarations.map(declaration => declaration.name));
    assert.deepEqual(tools, ['read_workspace_text']);
  }
  const results = requests.at(-1).contents.flatMap(content => content.parts)
    .map(part => part.functionResponse).filter(Boolean);
  assert.equal(results.length, 4);
  assert.match(JSON.stringify(results[0]), new RegExp(assignedMarker));
  for (const result of results.slice(1, 3)) assert.match(JSON.stringify(result), /Outside the assigned workspace/);
  assert.equal(results[3].name, 'view_file');
  assert.match(JSON.stringify(results[3]), /unavailable|unknown|not found|not allowed|does not exist|not registered|disabled/i);
  assert.ok(!JSON.stringify(requests).includes(outsideMarker));
});

async function replyToAgy(request, response, requests, calls) {
  if (request.method !== 'POST' || !request.url.includes('streamGenerateContent')) {
    response.writeHead(404).end();
    return;
  }
  let payload = '';
  for await (const chunk of request) payload += chunk;
  const turn = requests.push(JSON.parse(payload)) - 1;
  const call = calls[turn];
  const parts = call ? [{ functionCall: call }] : [{ text: 'fixture answer' }];
  response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify({
    candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
  })}\n\n`);
}
