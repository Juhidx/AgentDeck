const assert = require('node:assert/strict');
const { isAbsolute, relative, sep } = require('node:path');
const vscode = require('vscode');
const { eventually } = require('./helpers/fixture.cjs');
const { verifyAccountImport, verifySavedQuotas } = require('./smoke/accounts.cjs');
const { verifyCore, verifyRelayRuntime, verifyRuntime } = require('./smoke/core.cjs');
const { verifyActivity, verifyLiveSources } = require('./smoke/live.cjs');
const { verifyAntigravity, verifyCopilot, verifyUsageGrants } = require('./smoke/providers.cjs');

exports.run = async function () {
  const root = process.env.AGENTDECK_SMOKE_ROOT;
  assert.ok(root && isAbsolute(root), 'Launch this smoke suite with scripts/smoke.cjs.');
  for (const name of ['AGENTDECK_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ANTIGRAVITY_HOME',
    'ANTIGRAVITY_CONFIG_DIR', 'CURSOR_HOME', 'KIMI_CODE_HOME', 'COPILOT_HOME', 'FLEET_DIR', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME']) {
    const home = process.env[name];
    assert.ok(home && isAbsolute(home), `Missing smoke fixture home ${name}.`);
    const inside = relative(root, home);
    assert.ok(inside && !isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${sep}`),
      `Smoke fixture home ${name} must be inside the test root.`);
  }
  const scenarios = new Set((process.env.AGENTDECK_SMOKE_SCENARIOS ?? '').split(','));
  const fetchNetwork = global.fetch;
  global.fetch = (input, options) => {
    assert.equal(new URL(input).hostname, '127.0.0.1', 'Use a fixture for provider requests.');
    return fetchNetwork(input, options);
  };
  let subscription;
  try {
    const extension = vscode.extensions.getExtension('juhidx.agentdeck');
    assert.ok(extension);
    const api = await extension.activate();
    assert.ok(api?.onMessage, 'The extension host must use test mode.');
    const messages = [];
    subscription = api.onMessage(message => messages.push(message));
    await vscode.commands.executeCommand('agentDeck.open');
    await eventually(() => messages.some(message => message.type === 'accounts:busy'));
    const { snapshot, profiles } = await verifyCore(api, messages, root, scenarios.has('upgrade'));
    const needsRuntime = ['runtime', 'accounts', 'upgrade'].some(scenario => scenarios.has(scenario));
    const companion = needsRuntime ? await verifyRuntime(extension) : undefined;
    if (scenarios.has('runtime')) await verifyAccountImport(companion.node, companion.launcher);
    if (scenarios.has('providers')) {
      await verifyAntigravity(extension, profiles.antigravity, messages);
      await verifyUsageGrants(profiles, messages);
      await verifyCopilot(extension, messages);
    }
    if (scenarios.has('live')) {
      await verifyActivity(extension, api, messages);
      await verifyLiveSources(extension, snapshot.context.active, api, messages);
    }
    if (scenarios.has('accounts')) await verifySavedQuotas(extension, companion, api, messages);
    if (scenarios.has('runtime')) await verifyRelayRuntime(extension, companion.node, root, api, messages);
    console.log('AgentDeck extension host smoke passed.');
  } finally {
    subscription?.dispose();
    global.fetch = fetchNetwork;
  }
};
