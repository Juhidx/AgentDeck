const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { isAbsolute, join } = require('node:path');
const { createInterface } = require('node:readline');
const { test } = require('node:test');
const { createTempHomes, eventually } = require('../helpers/fixture.cjs');

const prompt = 'Read the AgentDeck KAP fixture';
const profile = 'agentdeck-consult-fixture';
const consultTools = ['Glob', 'Grep', 'Read'];
const reply = 'Fixture reply';
const fixtureReadMarker = 'AgentDeck isolated workspace fixture marker';

test('native Kimi applies profile precedence before sending prompts', { timeout: 30_000 }, async t => {
  const command = process.env.AGENTDECK_TEST_KIMI;
  assert.ok(command && isAbsolute(command), 'Set AGENTDECK_TEST_KIMI to an absolute Kimi executable or npm main.mjs path.');
  const { root, env } = await createTempHomes(t, 'AgentDeck Kimi compatibility ');
  const workspace = join(root, 'workspace');
  const shadowWorkspace = join(root, 'project-profile');
  const projectFile = join(shadowWorkspace, 'fixture.txt');
  const agents = join(env.KIMI_CODE_HOME, 'agents');
  await Promise.all([mkdir(workspace), writeProfile(agents, consultTools),
    writeProfile(join(shadowWorkspace, '.kimi-code', 'agents'), ['Read'])]);
  await writeFile(projectFile, `${fixtureReadMarker}\n`);

  const requests = [];
  const model = createServer((request, response) => {
    void replyAsFixtureModel(request, response, requests, projectFile).catch(() => response.destroy());
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const modelOrigin = `http://127.0.0.1:${model.address().port}/v1`;
  // Select only the OS paths and fixture homes needed by this process. Provider
  // credentials and proxy overrides from the caller must stay out of the probe.
  const childEnv = {
    PATH: env.PATH, SystemRoot: env.SystemRoot, TEMP: root, TMP: root,
    HOME: root, USERPROFILE: root, APPDATA: env.APPDATA, LOCALAPPDATA: env.LOCALAPPDATA,
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: join(root, 'xdg-data'),
    KIMI_CODE_HOME: env.KIMI_CODE_HOME, KIMI_DISABLE_TELEMETRY: '1',
    KIMI_MODEL_NAME: 'fixture', KIMI_MODEL_API_KEY: 'fixture', KIMI_MODEL_PROVIDER_TYPE: 'openai',
    KIMI_MODEL_BASE_URL: modelOrigin,
  };
  const args = ['web', '--json', '--no-open', '--host', '127.0.0.1', '--port', '0'];
  const useNode = command.endsWith('.mjs');
  const child = spawn(useNode ? process.execPath : command, useNode ? [command, ...args] : args,
    { cwd: workspace, env: childEnv, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const stopped = once(child, 'close').catch(() => undefined);
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await once(lines, 'line', { signal: AbortSignal.any([
      t.signal, AbortSignal.timeout(10_000), abortedWhenChildStops(stopped),
    ]) });
    const { origin, token, kimi_agent_protocol_version: version } = JSON.parse(line);
    const address = new URL(origin);
    assert.equal(address.protocol, 'http:');
    assert.equal(address.hostname, '127.0.0.1');
    assert.equal(address.origin, origin);
    assert.ok(typeof token === 'string' && token.length > 0);
    assert.equal(version, '1.0.0');
    const call = (path, body, bearer = token) => requestKap(origin, bearer, path, body, t.signal);
    const anonymous = await call('/api/v1/sessions', {}, '');
    assert.equal(anonymous.status, 401);

    const open = (selected, directory = workspace, workspaceRoot = directory) => call('/api/v1/sessions', {
      workspace_root: workspaceRoot, environment_id: 'local', environment_cwd: directory,
      agent_config: { profile: selected, permission_mode: 'manual' },
    });
    const missing = await open('agentdeck-missing-fixture');
    assert.notEqual(missing.code, 0);
    assert.match(missing.msg, /Unknown agent profile/);
    assert.equal(requests.length, 0);

    async function offeredTools(directory, input, workspaceRoot) {
      const session = await open(profile, directory, workspaceRoot);
      assert.equal(session.code, 0);
      assert.ok(typeof session.data?.id === 'string' && session.data.id.length > 0);
      const path = `/api/v1/sessions/${encodeURIComponent(session.data.id)}`;
      const submitted = await call(`${path}/prompts`, { content: [{ type: 'text', text: input }] });
      assert.equal(submitted.code, 0);
      const modelRequest = await eventually(() => requests.find(record => hasFixtureMessage(record, input)),
        { message: 'Kimi did not send the fixture prompt to the local model.' });
      const turn = await eventually(async () => {
        const history = await call(`${path}/agents/main/turns`);
        return history.data?.turns?.find(item => item.status === 'ended');
      }, { message: 'Kimi did not publish the completed turn.' });
      assert.equal(turn.outcome, 'completed');
      assert.deepEqual(turn.items.filter(item => item.type === 'assistant_message').map(item => item.text), [reply]);
      return modelRequest.tools.map(tool => tool.function.name).sort();
    }

    assert.deepEqual(await offeredTools(workspace, `${prompt} at ${projectFile}`), consultTools);
    assert.ok(requests.some(record => hasFixtureMessage(record, fixtureReadMarker)));
    // The local environment's cwd is where the project profile is discovered,
    // even if the request supplies a separate workspace registration root.
    assert.deepEqual(await offeredTools(shadowWorkspace, 'Read using the fixture project profile', workspace), ['Read']);
  } finally {
    lines.close();
    child.kill();
    await stopped;
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
  }
});

async function writeProfile(directory, tools) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${profile}.md`), [
    '---', `name: ${profile}`, 'description: AgentDeck read-only consultation fixture',
    `tools: [${tools.join(', ')}]`, 'subagents: []', '---',
    'Use the available read tools to answer the question.',
  ].join('\n'));
}

function abortedWhenChildStops(stopped) {
  const abort = new AbortController();
  void stopped.then(() => abort.abort(new Error('Kimi exited before publishing its startup banner.')));
  return abort.signal;
}

async function requestKap(origin, token, path, body, signal) {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  // KAP can return an application error in an HTTP 200 response.
  return { ...await response.json().catch(() => undefined), status: response.status };
}

function hasFixtureMessage(record, text) {
  return JSON.stringify(record.messages).includes(JSON.stringify(text).slice(1, -1));
}

async function replyAsFixtureModel(request, response, requests, projectFile) {
  let input = '';
  for await (const chunk of request) input += chunk;
  const payload = JSON.parse(input);
  requests.push(payload);
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const readRequested = hasFixtureMessage(payload, prompt) && !payload.messages.some(message => message.role === 'tool');
  const toolCall = { index: 0, id: 'fixture_read', type: 'function',
    function: { name: 'Read', arguments: JSON.stringify({ path: projectFile }) } };
  const chunks = readRequested
    ? [[{ role: 'assistant', tool_calls: [toolCall] }, null], [{}, 'tool_calls']]
    : [[{ role: 'assistant', content: reply }, null], [{}, 'stop']];
  for (const [delta, finish_reason] of chunks) {
    const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta, finish_reason }] };
    response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  response.end('data: [DONE]\n\n');
}
