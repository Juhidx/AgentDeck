const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { mkdir, readFile, realpath, symlink, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { isAbsolute, join } = require('node:path');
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
  let targets = [source];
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
    const target = targets[requests.length - 1];
    const parts = target ? [{ functionCall: { name: 'read_file', args: { Path: target } } }] :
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
