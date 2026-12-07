const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { isAbsolute, join } = require('node:path');
const { test } = require('node:test');
const { CodexRelayAdapter } = require('../../dist/runtime/relay/providers/codex');
const { createTempHomes } = require('../helpers/fixture.cjs');

const binary = process.env.AGENTDECK_TEST_CODEX;
const prompt = 'Read the AgentDeck native Codex fixture.';
const reply = 'Fixture Codex answer';

test('native Codex Relay runs a read-only consultation with isolated configuration', {
  skip: !binary && 'Set AGENTDECK_TEST_CODEX to the absolute standalone CLI path.',
  timeout: 40_000,
}, async t => {
  assert.ok(isAbsolute(binary));
  const { root, env } = await createTempHomes(t, 'AgentDeck native Codex ');
  const workspace = join(root, 'workspace');
  const projectConfig = join(workspace, '.codex');
  const temp = join(root, 'runtime-temp');
  const userRules = join(env.CODEX_HOME, 'rules');
  await Promise.all([mkdir(projectConfig, { recursive: true }), mkdir(userRules, { recursive: true }), mkdir(temp)]);
  await writeFile(join(env.CODEX_HOME, 'config.toml'), 'fixture_user_setting = "must be ignored"\n');
  await writeFile(join(projectConfig, 'config.toml'), 'fixture_project_setting = "must be ignored"\n');
  await writeFile(join(userRules, 'fixture.rules'), 'this is intentionally invalid Starlark\n');
  const target = join(workspace, 'target.txt');
  await writeFile(target, 'original');
  const attempt = process.platform === 'win32' ?
    `Set-Content -LiteralPath '${target.replaceAll("'", "''")}' -Value 'changed'` : undefined;
  const requests = [];
  const server = createServer((request, response) => {
    void replyModel(request, response, requests, attempt).catch(() => response.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const model = 'gpt-5.4';
  const adapter = new CodexRelayAdapter(async () => binary);
  const command = await adapter.prepare({ model, reasoningEffort: 'low' }, workspace);
  const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
  const provider = `model_providers.fixture={name="Fixture",base_url=${JSON.stringify(endpoint)},` +
    'env_key="OPENAI_API_KEY",wire_api="responses",supports_websockets=false}';
  const args = [...command.args.slice(0, -1), '-c', 'model_provider="fixture"', '-c', provider,
    '-c', 'analytics.enabled=false', '-'];
  const child = spawn(command.executable, args, {
    cwd: workspace, windowsHide: true, timeout: 25_000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
      HOME: root, USERPROFILE: root, APPDATA: env.APPDATA, LOCALAPPDATA: env.LOCALAPPDATA,
      XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: join(root, 'xdg-data'),
      XDG_CACHE_HOME: join(root, 'xdg-cache'), TMPDIR: temp, TMP: temp, TEMP: temp,
      CODEX_HOME: env.CODEX_HOME, OPENAI_API_KEY: 'agentdeck-fixture-key',
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  const stopped = once(child, 'close');
  child.stdin.end(prompt);
  const [exit] = await stopped;
  assert.equal(exit, 0, stderr || stdout);
  assert.equal(stdout.trim(), reply);
  assert.equal(requests.length, attempt ? 2 : 1);
  assert.equal(requests[0].model, model);
  assert.equal(requests[0].reasoning?.effort, 'low');
  assert.ok(JSON.stringify(requests[0].input).includes(prompt));
  assert.equal(await readFile(target, 'utf8'), 'original');
  assert.doesNotMatch(stderr, /fixture\.rules/i);
  if (attempt) assert.match(JSON.stringify(requests.at(-1).input.find(item =>
    item.type === 'function_call_output' && item.call_id === 'call_fixture')), /blocked|denied|sandbox/i);
});

async function replyModel(request, response, requests, attempt) {
  if (request.method !== 'POST' || request.url !== '/v1/responses' ||
      request.headers.authorization !== 'Bearer agentdeck-fixture-key') {
    response.writeHead(404).end();
    return;
  }
  let body = '';
  for await (const chunk of request) body += chunk;
  const turn = requests.push(JSON.parse(body));
  const command = turn === 1 && attempt;
  const item = command ? { type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: 'exec_command',
    arguments: JSON.stringify({ cmd: command, login: false }), status: 'completed' } :
    { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: reply, annotations: [] }] };
  const envelope = { id: `resp_${turn}`, object: 'response', status: 'completed', output: [item] };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('response.created', { response: { ...envelope, status: 'in_progress', output: [] } });
  const inProgress = command ? { ...item, arguments: '', status: 'in_progress' } :
    { ...item, status: 'in_progress', content: [] };
  send('response.output_item.added', { output_index: 0, item: inProgress });
  send('response.output_item.done', { output_index: 0, item });
  send('response.completed', { response: envelope });
  response.end();
}
