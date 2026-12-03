const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { resolve } = require('node:path');
const { ActivityPanel } = require('../../dist/extension/activity');
const { createTempHomes, eventually, withEnvOverrides } = require('./fixture.cjs');

const cli = resolve(__dirname, '../../dist/runtime/cli.js');

async function tempHome(t) {
  const { root: home, env } = await createTempHomes(t, 'AgentDeck activity ');
  return { home, env: { ...env, AGENTDECK_HOME: home } };
}

function runCli(env, ...args) {
  const child = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 8000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

function activityPanel(t, env, ...args) {
  const keys = ['AGENTDECK_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ANTIGRAVITY_HOME', 'FLEET_DIR'];
  withEnvOverrides(t, Object.fromEntries(keys.map(key => [key, env[key]])));
  const panel = new ActivityPanel(...args);
  t.after(() => panel.dispose());
  return panel;
}

function hook(program, env, provider, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [program, 'hook', provider, input.hook_event_name], {
      env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 8000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.stdin.once('error', reject);
    child.once('close', (code, signal) => {
      if (code !== 0) reject(new Error(`Hook process exited with ${code ?? signal}: ${stderr}`));
      else resolve({ stdout, stderr });
    });
    child.stdin.end(JSON.stringify(input));
  });
}

function manualClock() {
  let time = Date.now();
  let timer;
  return {
    now: () => time,
    set(callback) { return timer = callback; },
    clear(callback) { if (callback === timer) timer = undefined; },
    scheduled: () => timer !== undefined,
    async advance(ms) {
      await eventually(() => timer);
      time += ms;
      const callback = timer;
      timer = undefined;
      callback();
      await eventually(() => timer);
    },
  };
}

module.exports = { cli, tempHome, runCli, activityPanel, hook, manualClock };
