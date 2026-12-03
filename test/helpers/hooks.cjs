const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { createTempHomes, runCli } = require('./fixture.cjs');

const workspace = resolve(__dirname, '../..');
const cli = join(workspace, 'dist', 'runtime', 'cli.js');

async function temporaryHomes(t) {
  const { root: home, env: isolated } = await createTempHomes(t, "AgentDeck's hooks test ");
  const env = {
    ...isolated,
    AGENTDECK_HOME: join(home, 'runtime home'),
    CODEX_HOME: join(home, 'codex home'),
    CLAUDE_CONFIG_DIR: join(home, 'claude home'),
    ANTIGRAVITY_CONFIG_DIR: join(home, 'antigravity config'),
    ANTIGRAVITY_HOME: join(home, 'antigravity'),
    FLEET_DIR: join(home, 'fleet'),
  };
  await Promise.all([env.CODEX_HOME, env.CLAUDE_CONFIG_DIR].map(path => fs.mkdir(path)));
  return { home, env, launcher: join(env.AGENTDECK_HOME, 'launcher.cjs') };
}

function run(env, ...args) {
  return runCli(cli, env, args);
}

function success(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function readJson(path) {
  return JSON.parse(await fs.readFile(path, 'utf8'));
}

module.exports = { workspace, cli, temporaryHomes, run, success, readJson };
