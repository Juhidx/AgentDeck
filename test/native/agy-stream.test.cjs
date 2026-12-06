const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { isAbsolute, join } = require('node:path');
const test = require('node:test');
const { createTempHomes } = require('../helpers/fixture.cjs');

const binary = process.env.AGENTDECK_TEST_AGY;

test('native agy streams one consultation using the custom agent tool allowlist', {
  skip: !binary && 'Set AGENTDECK_TEST_AGY to the absolute native executable path.',
  timeout: 30_000,
}, async t => {
  assert.ok(isAbsolute(binary));
  const { root, env } = await createTempHomes(t, 'AgentDeck agy protocol ');
  const agents = join(root, '.gemini', 'config', 'agents');
  const workspace = join(root, 'workspace');
  const cwd = join(root, 'scratch');
  await Promise.all([mkdir(agents, { recursive: true }), mkdir(workspace), mkdir(cwd)]);
  const source = join(workspace, 'example.txt');
  const sourceMarker = 'fixture-source-marker';
  await writeFile(source, sourceMarker);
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
  const server = createServer(async (request, response) => {
    let payload = '';
    for await (const chunk of request) payload += chunk;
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
    const parts = requests.length === 1 ? [{ functionCall: { name: 'read_file', args: { Path: source } } }] :
      [{ text: 'fixture answer' }];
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
  const run = name => runConsultation(name, settings, { cwd, env: nativeEnv }, prompt);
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
});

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
