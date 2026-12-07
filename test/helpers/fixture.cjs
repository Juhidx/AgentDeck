const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout } = require('node:timers/promises');

const cleanupOptions = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 };
const fixtureFlags = /^(?:AGENTDECK_(?:RELAY_JOB_ID|ANTIGRAVITY_CLI|CODEX_RESET_GRANTS|CLAUDE_USAGE_LIMITS)|(?:GH|GITHUB)_(?:TOKEN|ENTERPRISE_TOKEN)|OPENAI_API_KEY|ANTHROPIC_API_KEY|(?:GOOGLE|GEMINI)_API_KEY|KIMI_MODEL_.*|KIMI_BIN|NODE_OPTIONS|ELECTRON_RUN_AS_NODE)$/i;

function fixtureEnvironment(root, overrides = {}) {
  const homes = {
    HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, 'xdg'), GH_CONFIG_DIR: join(root, 'gh'),
    LOCALAPPDATA: join(root, 'local-app-data'), APPDATA: join(root, 'app-data'),
    AGENTDECK_HOME: join(root, 'agentdeck'), CODEX_HOME: join(root, 'codex'),
    CLAUDE_CONFIG_DIR: join(root, 'claude'), ANTIGRAVITY_CONFIG_DIR: join(root, 'antigravity-config'),
    ANTIGRAVITY_HOME: join(root, 'antigravity'), CURSOR_HOME: join(root, 'cursor'), COPILOT_HOME: join(root, 'copilot'),
    KIMI_CODE_HOME: join(root, 'kimi'), FLEET_DIR: join(root, 'fleet'),
  };
  const overridesByName = new Map(Object.entries(homes).map(([key, value]) => [key, [key, value]]));
  for (const [key, value] of Object.entries(overrides)) {
    const name = key.toUpperCase();
    overridesByName.set(name, [overridesByName.get(name)?.[0] ?? key, value]);
  }
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !fixtureFlags.test(key) && !overridesByName.has(key.toUpperCase())));
  return { ...clean, AGY_BIN: join(root, 'unavailable-standalone-agy'), ...Object.fromEntries(overridesByName.values()) };
}

async function tempDirectory(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, cleanupOptions));
  return root;
}

async function createTempHomes(t, prefix = 'AgentDeck fixture ') {
  const root = await tempDirectory(t, prefix);
  return { root, env: fixtureEnvironment(root) };
}

function withEnvOverrides(t, overrides) {
  const prior = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  const apply = values => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(overrides);
  t.after(() => apply(prior));
}

function runCli(program, env, args, options = {}) {
  const child = spawnSync(process.execPath, [program, ...args],
    { env, encoding: 'utf8', windowsHide: true, timeout: 8000, ...options });
  assert.ifError(child.error);
  return child;
}

async function eventually(probe, { attempts = 200, interval = 60, message = 'Fixture condition was not reached.' } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await probe();
    if (result) return result;
    await setTimeout(interval);
  }
  assert.fail(message);
}

async function preloadLauncher(home, preload) {
  const launcher = join(home, 'launcher.cjs');
  const source = await readFile(launcher, 'utf8');
  await writeFile(launcher, `require(${JSON.stringify(preload)});\n${source}`);
}

module.exports = { cleanupOptions, createTempHomes, eventually, fixtureEnvironment, preloadLauncher, runCli, tempDirectory, withEnvOverrides };
