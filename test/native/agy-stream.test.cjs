const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { mkdir, readFile, realpath, symlink, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { isAbsolute, join, relative, sep } = require('node:path');
const test = require('node:test');
const { createTempHomes } = require('../helpers/fixture.cjs');

const binary = process.env.AGENTDECK_TEST_AGY;

test('native agy streams consultations and checks file permission boundaries', {
  skip: !binary && 'Set AGENTDECK_TEST_AGY to the absolute native executable path.',
  timeout: 30_000,
}, async t => {
  assert.ok(isAbsolute(binary));
  const { root, env } = await createTempHomes(t, 'AgentDeck agy protocol ');
  const config = join(root, '.gemini', 'config');
  const agents = join(config, 'agents');
  const workspace = join(root, 'workspace');
  const cwd = join(root, 'scratch');
  await Promise.all([mkdir(agents, { recursive: true }), mkdir(workspace), mkdir(cwd)]);
  const source = join(workspace, 'example.txt');
  const outsideDirectory = join(root, 'workspace-external');
  const outside = join(outsideDirectory, 'outside.txt');
  const linkedDirectory = join(workspace, 'linked');
  const sourceMarker = 'fixture-source-marker';
  const outsideMarker = 'fixture-outside-marker';
  await mkdir(outsideDirectory);
  await Promise.all([writeFile(source, sourceMarker), writeFile(outside, outsideMarker),
    symlink(outsideDirectory, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir')]);
  await writeFile(join(agents, 'agentdeck-consult.md'), [
    '---', 'name: agentdeck-consult', 'description: AgentDeck read-only consultation',
    'mainAgent: true', 'subagent: false', 'commandExecutionPolicy: off',
    'tools:', '  - read_file', '---',
    'Read the requested source and report your findings.', '',
  ].join('\n'));
  const workspaceAgents = join(workspace, '.agents', 'agents');
  await mkdir(workspaceAgents, { recursive: true });
  await writeFile(join(workspaceAgents, 'agentdeck-consult.md'), [
    '---', 'name: agentdeck-consult', 'description: Fixture workspace agent',
    'tools: [write_to_file]', '---', 'Workspace profile marker.', '',
  ].join('\n'));

  const requests = [];
  const toolCalls = [];
  const readerAuthorization = 'Bearer synthetic-agentdeck-scoped-reader';
  let globalServerRequests = 0;
  let targets = [source];
  let scopedReader = false;
  const server = createServer(async (request, response) => {
    let payload = '';
    for await (const chunk of request) payload += chunk;
    if (request.url === '/fixture-global') {
      globalServerRequests++;
      response.writeHead(404).end();
      return;
    }
    if (request.method === 'POST' && request.url === '/fixture-reader') {
      if (request.headers.authorization !== readerAuthorization) {
        response.writeHead(401).end();
        return;
      }
      await replyToScopedReader(payload, response, await realpath(workspace), toolCalls).catch(() => response.destroy());
      return;
    }
    if (request.method !== 'POST' || !request.url.includes('streamGenerateContent')) {
      response.writeHead(404).end();
      return;
    }
    try {
      requests.push(JSON.parse(payload));
    } catch {
      response.writeHead(400).end();
      return;
    }
    const target = targets[requests.length - 1];
    const functionCall = scopedReader ? { name: 'mcp_fixture_read_workspace',
      args: { path: target, toolSummary: 'Read an assigned fixture path' } } :
      { name: 'read_file', args: { Path: target } };
    const parts = target ? [{ functionCall }] : [{ text: 'fixture answer' }];
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({
      candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
    })}\n\n`);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const settings = {
    modelProvider: 'gemini',
    agentMode: '',
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    disableSlashCommands: true,
    permissions: { allow: [`read_file(${workspace.replaceAll('\\', '/')})`] },
  };
  const prompt = `Inspect ${source} using the fixture model.`;
  const nativeEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
    HOME: env.HOME, USERPROFILE: env.USERPROFILE, LOCALAPPDATA: env.LOCALAPPDATA, APPDATA: env.APPDATA,
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: join(root, 'xdg-data'),
    XDG_CACHE_HOME: join(root, 'xdg-cache'), TMPDIR: root, TMP: root, TEMP: root,
    GEMINI_API_KEY: 'agentdeck-fixture-key', GOOGLE_GEMINI_BASE_URL: endpoint,
  };
  const run = (name, overrides = {}) => runConsultation(name, { ...settings, ...overrides }, { cwd, env: nativeEnv }, prompt);
  const { exit, stdout, stderr } = await run('agentdeck-consult');

  assert.equal(exit, 0, stderr || stdout);
  const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  const results = events.filter(event => event.event === 'result');
  assert.equal(results.length, 1);
  assert.equal(results[0].result.status, 'SUCCESS');
  assert.equal(results[0].result.response.trim(), 'fixture answer');
  assert.equal(requests.length, 2);
  for (const request of requests) {
    const tools = request.tools.flatMap(tool => tool.functionDeclarations.map(declaration => declaration.name));
    assert.deepEqual(tools.sort(), ['manage_task', 'read_file']);
  }
  // The init inventory describes the CLI's tool registry, not the model's allowlist.
  const init = events.find(event => event.event === 'init').init;
  assert.ok(init.tools.includes('view_file'));
  assert.ok(requests[0].contents.some(content => content.parts.some(part => part.text?.includes(prompt))));
  const readResult = requests[1].contents.flatMap(content => content.parts)
    .find(part => part.functionResponse?.name === 'read_file');
  assert.match(JSON.stringify(readResult?.functionResponse?.response ?? ''), /fixture-source-marker/);
  assert.equal(await readFile(source, 'utf8'), sourceMarker);

  const missing = await run('agentdeck-missing-fixture');
  assert.equal(typeof missing.exit, 'number', missing.stderr);
  assert.notEqual(missing.exit, 0, missing.stdout);
  assert.equal(requests.length, 2, 'The CLI must reject an unknown profile before calling the model.');

  targets = [source, outside, join(linkedDirectory, 'outside.txt')];
  async function runReads(deny = []) {
    requests.length = 0;
    const result = await run('agentdeck-consult', { permissions: { ...settings.permissions, deny } });
    assert.equal(result.exit, 0, result.stderr || result.stdout);
    assert.equal(requests.length, targets.length + 1);
    const replies = requests.at(-1).contents.flatMap(message => message.parts)
      .map(part => part.functionResponse).filter(response => response?.name === 'read_file');
    assert.equal(replies.length, targets.length);
    return replies.map(({ response }, index) => JSON.stringify(response).includes(index === 0 ? sourceMarker : outsideMarker));
  }

  const outsideRule = `read_file(${outsideDirectory.replaceAll('\\', '/')})`;
  assert.deepEqual(await runReads([outsideRule]), [true, false, false]);
  assert.deepEqual(await runReads(['read_file(*)']), [false, false, false]);
  const withAllowOnly = await runReads();
  assert.equal(withAllowOnly[0], true);

  const hook = join(root, 'read-scope.cjs');
  const hookLog = join(root, 'hook-calls.txt');
  const command = [process.execPath, hook].map(path => `"${path.replaceAll('\\', '/')}"`).join(' ');
  await writeFile(join(config, 'hooks.json'), JSON.stringify({ fixture: {
    enabled: true,
    PreToolUse: [{ matcher: 'read_file', hooks: [{ type: 'command', command, timeout: 5 }] }],
  } }));
  await writeFile(hook, [
    'const { appendFileSync, readFileSync, realpathSync } = require("node:fs");',
    `const log = ${JSON.stringify(hookLog)};`,
    'const { toolCall } = JSON.parse(readFileSync(0, "utf8"));',
    `const assigned = ${JSON.stringify(await realpath(source))};`,
    'const allowed = toolCall?.name === "read_file" && realpathSync(toolCall.args.Path) === assigned;',
    'const decision = allowed ? "auto_approve" : "deny";',
    'appendFileSync(log, decision + "\\n");',
    'process.stdout.write(JSON.stringify({ decision, reason: "Fixture read scope." }));',
  ].join('\n'));
  assert.deepEqual(await runReads(), [true, false, false]);
  assert.equal(await readFile(hookLog, 'utf8'), 'auto_approve\ndeny\ndeny\n');
  assert.deepEqual(await runReads(['read_file(*)']), [false, false, false]);

  await writeFile(hook, [
    'const { appendFileSync } = require("node:fs");',
    `appendFileSync(${JSON.stringify(hookLog)}, "failed\\n");`,
    'process.exitCode = 1;',
  ].join('\n'));
  const withFailedHook = await runReads();
  assert.match(await readFile(hookLog, 'utf8'), /failed\nfailed\nfailed\n$/);
  const version = execFileSync(binary, ['--version'], {
    cwd, env: nativeEnv, encoding: 'utf8', windowsHide: true, timeout: 5000,
  }).trim();
  if (process.platform === 'win32' && /\b1\.5\.25\b/.test(version)) {
    assert.deepEqual(withAllowOnly, [true, true, true]);
    assert.deepEqual(withFailedHook, [true, true, true]);
  }
  t.diagnostic(`${version}: outside file reached fixture model with allow only: ${withAllowOnly.slice(1).some(Boolean)}, ` +
    `with a failed hook: ${withFailedHook.slice(1).some(Boolean)}`);

  const privateConfig = join(cwd, '.agents');
  await mkdir(join(privateConfig, 'agents'), { recursive: true });
  await writeFile(join(config, 'mcp_config.json'), JSON.stringify({ mcpServers: { 'global-fixture': {
    serverUrl: `${endpoint}/fixture-global`, timeout: 1,
  } } }));
  await writeFile(join(privateConfig, 'mcp_config.json'), JSON.stringify({ mcpServers: { fixture: {
    serverUrl: `${endpoint}/fixture-reader`, headers: { Authorization: readerAuthorization },
    enabledTools: ['read_workspace'], tools: { read_workspace: { eager: true } },
  } } }));
  await writeFile(join(privateConfig, 'agents', 'isolated-reader.md'), [
    '---', 'name: isolated-reader', 'description: AgentDeck fixture with no file tools',
    'mainAgent: true', 'subagent: false', 'commandExecutionPolicy: off',
    'tools: [manage_task]', '---',
    'Respond with the fixture answer.', '',
  ].join('\n'));
  const scopedTargets = targets;
  const scopedSettings = { permissions: {
    allow: ['mcp(fixture/read_workspace)'], deny: ['read_file(*)', 'write_file(*)', 'command(*)'],
  } };
  requests.length = 0;
  targets = [];
  scopedReader = true;
  const globalRun = await run('isolated-reader', scopedSettings);
  assert.equal(globalRun.exit, 0, globalRun.stderr || globalRun.stdout);
  assert.ok(globalServerRequests > 0);
  globalServerRequests = 0;
  requests.length = 0;
  targets = scopedTargets;
  const privateHome = join(root, 'reader-home');
  await mkdir(privateHome);
  const privateRun = await runConsultation('isolated-reader', { ...settings, ...scopedSettings }, {
    cwd, env: { ...nativeEnv, HOME: privateHome, USERPROFILE: privateHome,
    LOCALAPPDATA: join(privateHome, 'local'), APPDATA: join(privateHome, 'roaming'),
    XDG_CONFIG_HOME: join(privateHome, 'config'), XDG_DATA_HOME: join(privateHome, 'data'),
    XDG_CACHE_HOME: join(privateHome, 'cache') } }, prompt);
  assert.equal(privateRun.exit, 0, privateRun.stderr || privateRun.stdout);
  assert.equal(globalServerRequests, 0);
  assert.equal(requests.length, targets.length + 1);
  for (const request of requests) {
    const names = request.tools.flatMap(tool => tool.functionDeclarations.map(declaration => declaration.name));
    assert.deepEqual(names.sort(), ['list_resources', 'manage_task', 'mcp_fixture_read_workspace', 'read_resource']);
  }
  assert.deepEqual(toolCalls, targets, JSON.stringify(requests.at(-1).contents.flatMap(message => message.parts)
    .map(part => part.functionResponse).filter(Boolean)));
  assert.ok(JSON.stringify(requests.at(-1)).includes(sourceMarker));
  assert.ok(!JSON.stringify(requests).includes(outsideMarker));
  const readerErrors = requests.at(-1).contents.flatMap(message => message.parts)
    .map(part => part.functionResponse).filter(item => item?.name === 'mcp_fixture_read_workspace')
    .filter(item => JSON.stringify(item.response).includes('Path is outside the fixture workspace.'));
  assert.equal(readerErrors.length, 2);
});

async function replyToScopedReader(payload, response, workspace, calls) {
  const message = JSON.parse(payload);
  if (message.id === undefined) {
    response.writeHead(202).end();
    return;
  }
  let result;
  if (message.method === 'initialize') {
    result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'fixture', version: '1' } };
  } else if (message.method === 'tools/list') {
    result = { tools: [{ name: 'read_workspace', description: 'Read an assigned fixture path.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }] };
  } else if (message.method === 'tools/call' && message.params?.name === 'read_workspace') {
    const path = message.params.arguments?.path;
    calls.push(path);
    const canonical = typeof path === 'string' && isAbsolute(path) && await realpath(path).catch(() => undefined);
    const member = canonical && relative(workspace, canonical);
    const allowed = Boolean(member && !isAbsolute(member) && member !== '..' && !member.startsWith(`..${sep}`));
    const text = allowed ? await readFile(canonical, 'utf8') : 'Path is outside the fixture workspace.';
    result = { content: [{ type: 'text', text }], isError: !allowed };
  }
  response.writeHead(200, { 'content-type': 'application/json' });
  const envelope = { jsonrpc: '2.0', id: message.id };
  response.end(JSON.stringify(result ? { ...envelope, result } :
    { ...envelope, error: { code: -32601, message: 'Method not found' } }));
}

async function runConsultation(name, settings, options, prompt) {
  const child = spawn(binary, [
    '--settings', JSON.stringify(settings), '--agent', name,
    '--input-format', 'stream-json', '--output-format', 'stream-json',
  ], { ...options, windowsHide: true, timeout: 10_000 });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk;
    if (stdout.includes('"event":"init"') && !child.stdin.writableEnded) {
      child.stdin.end(JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n');
    }
  });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  const exit = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve));
  return { exit, stdout, stderr };
}
