const assert = require('node:assert/strict');
const { mkdir, readFile, symlink, unlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { installRuntime, launcherPath } = require('../dist/runtime/install');
const { DurableRelayJobs } = require('../dist/runtime/relay/durable-jobs');
const { RelayStartTool } = require('../dist/runtime/relay/job-tools');
const { KimiRelayAdapter } = require('../dist/runtime/relay/providers/kimi');
const { KimiAccountCredentials } = require('../dist/runtime/relay/providers/kimi-account');
const { createTempHomes, eventually, runCli, withEnvOverrides } = require('./helpers/fixture.cjs');

const access = 'synthetic.bearer.token';
const refresh = 'synthetic.refresh.token';
const endpoint = 'https://api.kimi.com/coding/v1';
const timestamp = 1_800_000_000;

function accountConfig({ base = endpoint, key = 'oauth/kimi-code', host } = {}) {
  return [
    'default_model = "kimi-code/default"',
    '[providers."managed:kimi-code"]', 'type = "kimi"', `base_url = ${JSON.stringify(base)}`,
    '[providers."managed:kimi-code".oauth]', 'storage = "file"', `key = ${JSON.stringify(key)}`,
    ...(host ? [`oauth_host = ${JSON.stringify(host)}`] : []),
    '[models."kimi-code/default"]', 'provider = "managed:kimi-code"', 'model = "native-default"',
    'max_context_size = 262144', 'capabilities = ["thinking", "tool_use"]',
    '[models.alternate]', 'provider = "managed:kimi-code"', 'model = "native-alternate"',
    'max_context_size = 400000', 'capabilities = ["thinking"]',
    '[models.incompatible]', 'provider = "managed:kimi-code"', 'model = "other-protocol"',
    'protocol = "anthropic"', 'max_context_size = 262144',
    '[models.foreign]', 'provider = "separate-provider"', 'model = "outside-provider"', 'max_context_size = 262144',
    '[[hooks]]', 'event = "Stop"', 'command = "fixture-never-run"',
  ].join('\n');
}

function storedToken(expires = timestamp + 3600, extras = {}) {
  return JSON.stringify({ access_token: access, refresh_token: refresh, expires_at: expires, token_type: 'Bearer', ...extras });
}

test('Kimi reads only active bearer credentials associated with the configured managed endpoint', async t => {
  const { env, root } = await createTempHomes(t, 'AgentDeck Kimi credentials ');
  const credentials = join(env.KIMI_CODE_HOME, 'credentials');
  await mkdir(credentials, { recursive: true });
  const config = join(env.KIMI_CODE_HOME, 'config.toml');
  const token = join(credentials, 'kimi-code.json');
  const account = new KimiAccountCredentials(() => env.KIMI_CODE_HOME, () => timestamp * 1000);
  const probe = model => account.modelEnvironment(model);
  const source = accountConfig();
  await writeFile(config, source);
  await writeFile(token, storedToken());
  assert.deepEqual(await probe(), {
    KIMI_MODEL_NAME: 'native-default', KIMI_MODEL_API_KEY: access, KIMI_MODEL_PROVIDER_TYPE: 'kimi',
    KIMI_MODEL_BASE_URL: endpoint, KIMI_MODEL_MAX_CONTEXT_SIZE: '262144', KIMI_MODEL_CAPABILITIES: 'thinking,tool_use',
  });
  assert.equal((await probe('alternate')).KIMI_MODEL_NAME, 'native-alternate');
  assert.equal((await probe('native-alternate')).KIMI_MODEL_MAX_CONTEXT_SIZE, '400000');
  assert.equal(await probe('foreign'), undefined);
  assert.equal(await probe('incompatible'), undefined);
  for (const invalid of [storedToken(timestamp), storedToken(undefined, { revoked_reason_code: 'revoked' }),
    storedToken(undefined, { access_token: 'invalid\nheader' }), 'invalid json']) {
    await writeFile(token, invalid);
    assert.equal(await probe(), undefined);
  }
  await writeFile(token, storedToken());
  for (const unsafe of [accountConfig({ base: 'https://fixture.invalid/coding/v1' }),
    accountConfig({ key: 'oauth/../unrelated' }), accountConfig({ host: 'https://fixture.invalid' }),
    accountConfig({ base: endpoint + '?redirect=fixture' })]) {
    await writeFile(config, unsafe);
    assert.equal(await probe(), undefined);
  }
  await writeFile(config, source);
  assert.equal(await readFile(token, 'utf8'), storedToken());
  if (process.platform !== 'win32') {
    await unlink(token);
    const linked = join(root, 'unrelated.json');
    await writeFile(linked, storedToken());
    await symlink(linked, token);
    assert.equal(await probe(), undefined);
  }

  const oauthHost = 'https://auth.kimi.ai';
  const baseUrl = 'https://api.kimi.ai/coding/v1';
  const slot = 'kimi-code-env-0e4f99c69cc27850';
  await writeFile(config, accountConfig({ base: baseUrl, key: `oauth/${slot}`, host: oauthHost }));
  await writeFile(join(credentials, `${slot}.json`), storedToken());
  assert.equal((await probe()).KIMI_MODEL_BASE_URL, baseUrl);
});

test('the installed Kimi route discovers a signed-in account and isolates the detached worker', async t => {
  const { env, root } = await createTempHomes(t, 'AgentDeck Kimi account Relay ');
  const credentials = join(env.KIMI_CODE_HOME, 'credentials');
  const workspace = join(root, 'project');
  await Promise.all([mkdir(credentials, { recursive: true }), mkdir(workspace)]);
  const config = join(env.KIMI_CODE_HOME, 'config.toml');
  const token = join(credentials, 'kimi-code.json');
  const source = accountConfig();
  const original = storedToken(Math.floor(Date.now() / 1000) + 3600);
  await Promise.all([writeFile(config, source), writeFile(token, original)]);
  const shim = join(root, 'main.mjs');
  await writeFile(shim, [
    'import assert from "node:assert/strict";',
    'import { createServer } from "node:http";',
    'import { readdir, readFile } from "node:fs/promises";',
    'import { join } from "node:path";',
    `assert.equal(process.env.KIMI_MODEL_API_KEY, ${JSON.stringify(access)});`,
    `assert.equal(process.env.KIMI_MODEL_BASE_URL, ${JSON.stringify(endpoint)});`,
    'assert.equal(process.env.KIMI_MODEL_PROVIDER_TYPE, "kimi");',
    'assert.equal(process.env.KIMI_MODEL_NAME, "native-alternate");',
    'assert.equal(process.env.KIMI_MODEL_THINKING_EFFORT, "high");',
    `assert.ok(!Object.values(process.env).includes(${JSON.stringify(refresh)}));`,
    'const home = process.env.KIMI_CODE_HOME;',
    'assert.deepEqual((await readdir(home)).sort(), ["agents", "config.toml"]);',
    'assert.match(await readFile(join(home, "agents", "agentdeck-relay-consult.md"), "utf8"), /tools: \\[Read, Grep, Glob\\]/);',
    'const permissions = await readFile(join(home, "config.toml"), "utf8");',
    'const rules = Array.from(permissions.matchAll(/decision = "ask"\\npattern = "(\\w+)"/g), match =>',
    '  ({ decision: "ask", pattern: match[1] }));',
    'assert.deepEqual(rules.map(rule => rule.pattern), ["Read", "Grep", "Glob"]);',
    'const answer = { status: "ended", outcome: "completed", items: [{ type: "assistant_message",',
    '  text: "Fixture answer " + process.env.KIMI_MODEL_API_KEY }] };',
    'const server = createServer((request, response) => {',
    '  request.resume();',
    '  assert.equal(request.headers.authorization, "Bearer private-kap-fixture");',
    '  const path = request.url;',
    '  const data = path === "/api/v1/config" ? { permission: { rules } } :',
    '    path === "/api/v1/sessions" ? { id: "session_00000000-0000-0000-0000-000000000001", environment_cwd: process.cwd() } :',
    '    path.endsWith("/turns") ? { turns: [answer] } : { status: "accepted" };',
    '  response.setHeader("Content-Type", "application/json");',
    '  response.end(JSON.stringify({ code: 0, data }));',
    '});',
    'server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({',
    '  origin: "http://127.0.0.1:" + server.address().port, token: "private-kap-fixture", kimi_agent_protocol_version: "1.0.0",',
    '})));',
  ].join('\n'));
  const relayEnv = { ...env, KIMI_BIN: shim, KIMI_MODEL_NAME: undefined, KIMI_MODEL_API_KEY: undefined,
    KIMI_MODEL_BASE_URL: 'https://ignored.invalid/v1' };
  withEnvOverrides(t, relayEnv);
  await installRuntime(process.execPath, env.AGENTDECK_HOME);
  const launcher = launcherPath(env.AGENTDECK_HOME);
  const catalog = () => runCli(launcher, relayEnv, ['mcp', 'kimi'], { cwd: workspace, input: [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fixture', version: '1' },
    } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ].map(message => JSON.stringify(message)).join('\n') + '\n' });
  const registered = catalog();
  assert.equal(registered.status, 0, registered.stderr);
  assert.match(registered.stdout, /ask_kimi_start/);
  assert.doesNotMatch(registered.stdout, /synthetic\.(bearer|refresh)\.token/);
  const migration = runCli(launcher, relayEnv, ['mcp', 'plan', 'codex'], { cwd: workspace });
  assert.equal(migration.status, 0, migration.stderr);
  assert.ok(JSON.parse(migration.stdout).changes.some(change => change.name === 'kimi'));

  const jobs = new DurableRelayJobs();
  const adapter = new KimiRelayAdapter();
  const start = new RelayStartTool('kimi', adapter, jobs);
  const { job_id: jobId } = await start.run({ working_directory: workspace, prompt: 'fixture', model: 'alternate',
    reasoning_effort: 'high', timeout_seconds: 10 });
  const directory = join(workspace, '.worker-state', 'durable-jobs', 'runs', jobId);
  const meta = join(directory, 'meta.json');
  const ended = await eventually(async () => {
    const data = JSON.parse(await readFile(meta, 'utf8'));
    return data.finished_at && data;
  });
  assert.equal(ended.status, 'completed', await readFile(join(directory, 'stderr.log'), 'utf8'));
  assert.equal((await jobs.readOutput(workspace, jobId, 'kimi')).output, 'Fixture answer [redacted]');
  assert.doesNotMatch(await readFile(meta, 'utf8'), /synthetic\.(bearer|refresh)\.token/);
  assert.equal(await readFile(config, 'utf8'), source);
  assert.equal(await readFile(token, 'utf8'), original);

  await writeFile(token, storedToken(1));
  assert.doesNotMatch(catalog().stdout, /ask_kimi_start/);
  await assert.rejects(start.run({ working_directory: workspace, prompt: 'fixture' }), /refresh a supported Kimi Code sign-in/);
  const explicit = { ...relayEnv, KIMI_MODEL_NAME: 'explicit', KIMI_MODEL_API_KEY: 'explicit-key' };
  assert.match(runCli(launcher, explicit, ['mcp', 'plan', 'codex'], { cwd: workspace }).stdout, /"name": "kimi"/);
});
