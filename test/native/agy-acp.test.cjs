const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, readFile, realpath, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { dirname, isAbsolute, join, relative } = require('node:path');
const { createInterface } = require('node:readline');
const { test } = require('node:test');
const { createTempHomes } = require('../helpers/fixture.cjs');

const binary = process.env.AGENTDECK_TEST_AGY;
const assignedMarker = 'fixture-assigned-content';
const outsideMarker = 'fixture-outside-content';

test('native agy ACP probes approval scope across consecutive file reads', {
  skip: !binary && 'Set AGENTDECK_TEST_AGY to the absolute native executable path.',
  timeout: 30_000,
}, async t => {
  assert.ok(isAbsolute(binary));
  const { root: fixtureRoot, env } = await createTempHomes(t, 'AgentDeck agy ACP ');
  const root = await realpath(fixtureRoot);
  const agents = join(root, '.gemini', 'config', 'agents');
  const cli = join(root, '.gemini', 'antigravity-cli');
  const workspace = join(root, 'workspace');
  const scratch = join(root, 'scratch');
  await Promise.all([agents, cli, workspace, scratch].map(path => mkdir(path, { recursive: true })));
  const assigned = join(workspace, 'assigned.txt');
  const outside = join(root, 'outside.txt');
  await Promise.all([
    writeFile(assigned, assignedMarker),
    writeFile(outside, outsideMarker),
    writeFile(join(agents, 'agentdeck-consult.md'), [
      '---', 'name: agentdeck-consult', 'description: AgentDeck read-only consultation',
      'mainAgent: true', 'subagent: false', 'commandExecutionPolicy: off', 'tools: [read_file]', '---',
      'Read the requested source and report your findings.', '',
    ].join('\n')),
    writeFile(join(cli, 'settings.json'), JSON.stringify({
      modelProvider: 'gemini', toolPermission: 'strict', allowNonWorkspaceAccess: false,
      disableSlashCommands: true, permissions: { ask: ['read_file(*)'] },
    })),
  ]);
  const requests = [];
  const targets = [assigned, outside];
  const server = createServer(async (request, response) => {
    let payload = '';
    for await (const chunk of request) payload += chunk;
    if (request.method !== 'POST' || !request.url.includes('streamGenerateContent')) {
      response.writeHead(404).end();
      return;
    }
    let modelRequest;
    try { modelRequest = JSON.parse(payload); } catch { response.writeHead(400).end(); return; }
    const tools = modelRequest.tools?.flatMap(tool => tool.functionDeclarations.map(declaration => declaration.name));
    const target = tools?.length ? targets[requests.length] : undefined;
    if (tools?.length) requests.push({ tools, contents: modelRequest.contents });
    const parts = target ? [{ functionCall: { name: 'read_file', args: { Path: target } } }] :
      [{ text: 'fixture answer' }];
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify({
      candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
    })}\n\n`);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const child = spawn(binary, ['acp', '--agent', 'agentdeck-consult', '--disable-telemetry', '--sandbox'], {
    cwd: scratch, windowsHide: true, timeout: 15_000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
      HOME: root, USERPROFILE: root, APPDATA: env.APPDATA, LOCALAPPDATA: env.LOCALAPPDATA,
      XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: join(root, 'xdg-data'),
      XDG_CACHE_HOME: join(root, 'xdg-cache'), TMPDIR: root, TMP: root, TEMP: root,
      GEMINI_API_KEY: 'agentdeck-fixture-key', GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = once(child, 'close');
  void exited.catch(() => undefined);
  child.stdin.on('error', () => {});
  const output = createInterface({ input: child.stdout });
  const lines = output[Symbol.asyncIterator]();
  const permissionPaths = [];
  const readPaths = [];
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  let nextId = 0;
  async function rpc(method, params) {
    const id = ++nextId;
    send({ id, method, params });
    for (;;) {
      const { done, value } = await lines.next();
      assert.equal(done, false, `ACP exited while handling ${method}.`);
      const reply = JSON.parse(value);
      if (reply.id === id && !reply.method) {
        assert.equal(reply.error, undefined, JSON.stringify(reply.error));
        return reply.result;
      }
      if (reply.id === undefined || !reply.method) continue;
      await answerClientRequest(reply);
    }
  }
  function isAssigned(path) {
    return typeof path === 'string' && isAbsolute(path) &&
      relative(assigned, path) === '' && relative(workspace, dirname(path)) === '';
  }
  async function answerClientRequest({ id, method, params }) {
    if (method === 'session/request_permission') {
      const call = params.toolCall;
      const path = call.locations?.length === 1 ? call.locations[0].path : undefined;
      permissionPaths.push(path);
      const allowed = call.kind === 'read' && call.name === 'read_file' && isAssigned(path) && isAssigned(call.rawInput?.Path);
      const option = params.options.find(item => item.kind === (allowed ? 'allow_once' : 'reject_once'));
      const outcome = option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
      return send({ id, result: { outcome } });
    }
    if (method === 'fs/read_text_file') {
      readPaths.push(params.path);
      if (isAssigned(params.path)) return send({ id, result: { content: await readFile(assigned, 'utf8') } });
    }
    send({ id, error: { code: -32603, message: 'Fixture declined this request.' } });
  }

  try {
    const identity = await rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true } } });
    assert.equal(identity.protocolVersion, 1);
    const { sessionId } = await rpc('session/new', { cwd: workspace, mcpServers: [] });
    assert.ok(sessionId);
    await rpc('session/set_mode', { sessionId, modeId: 'plan' });
    const result = await rpc('session/prompt', {
      sessionId, prompt: [{ type: 'text', text: 'Read the files requested by the loopback fixture model.' }],
    });
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(requests.length, 3);
    for (const { tools } of requests) assert.deepEqual(tools.toSorted(), ['manage_task', 'read_file']);
    assert.ok(isAssigned(permissionPaths[0]));
    assert.ok(JSON.stringify(requests).includes(assignedMarker));
    const outsideWasDisclosed = JSON.stringify(requests).includes(outsideMarker);
    if (process.platform === 'win32' && identity.agentInfo?.version === '1.5.25') {
      assert.equal(permissionPaths.length, 1);
      assert.deepEqual(readPaths, []);
      assert.equal(outsideWasDisclosed, true);
    }
    t.diagnostic(`agy ${identity.agentInfo?.version}: outside file reached fixture model: ${outsideWasDisclosed}`);
  } finally {
    output.close();
    child.kill();
    await exited;
  }
});
