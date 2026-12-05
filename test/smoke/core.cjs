const assert = require('node:assert/strict');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const vscode = require('vscode');
const { eventually } = require('../helpers/fixture.cjs');
const { moduleAt, refreshProfiles } = require('./support.cjs');

async function verifyCore(api, messages, root) {
  const report = await vscode.commands.executeCommand('agentDeck.showDiagnostics');
  assert.deepEqual(report.codex, { credentialStore: 'file', accountsManager: 'inactive' });
  assert.equal(report.antigravity.credentialStore, 'hub-managed');
  assert.doesNotMatch(JSON.stringify(report), /auth\.json|fixture-|agentdeck home/i);

  const snapshot = await vscode.commands.executeCommand('agentDeck.refresh');
  assert.equal(snapshot.status, 'available');
  assert.equal(snapshot.windows[0].usedPercent, 42);
  assert.equal(snapshot.context.active.usedPercent, 25);
  assert.equal(snapshot.context.active.usedTokens, 50_000);
  assert.equal(snapshot.context.conversations.length, 2);
  const profiles = await refreshProfiles();
  assert.deepEqual(profiles.codex, snapshot);
  assert.deepEqual(profiles.claude.windows.map(window => window.usedPercent), [65, 89]);
  assert.equal(profiles.claude.context.usedPercent, 37);
  assert.equal(profiles.antigravity.provider, 'antigravity');
  assert.equal(profiles.copilot, undefined);
  const codex = messages.findLast(message => message.type === 'quotas:profile' && message.snapshot.provider === 'codex');
  assert.equal(codex.snapshot.pace.primary.burnRatePerHour, 24);
  assert.deepEqual(codex.snapshot.pace.primary.forecast, { kind: 'lasts' });
  await eventually(() => messages.some(message => message.type === 'quotas:contextTitles' &&
    message.provider === 'codex' && message.titles[snapshot.context.active.sessionId] === 'Review usage for [email]'));

  const previous = process.env.CODEX_HOME;
  const unreadable = join(root, 'unreadable-codex');
  await mkdir(unreadable);
  await writeFile(join(unreadable, 'sessions'), 'Fixture file in place of a directory');
  process.env.CODEX_HOME = unreadable;
  try {
    const first = messages.length;
    api.sendRequest({ type: 'quotas:refresh' });
    await eventually(() => {
      const unreadableProfile = messages.findIndex((message, index) => index >= first &&
        message.type === 'quotas:profile' && message.snapshot.provider === 'codex' && message.snapshot.status === 'unreadable');
      return unreadableProfile >= 0 && messages.slice(unreadableProfile + 1).some(message => message.type === 'quotas:update');
    });
  } finally {
    process.env.CODEX_HOME = previous;
  }
  const recovered = await vscode.commands.executeCommand('agentDeck.refresh');
  assert.equal(recovered.windows[0].usedPercent, 42);
  console.log('AgentDeck verified quota readings, pace, masked context titles, and refresh recovery.');
  return { snapshot, profiles };
}

async function verifyRuntime(extension) {
  const { installedRuntime, launcherPath } = moduleAt(extension, 'runtime/install.js');
  const runtime = await eventually(async () => {
    const installed = await installedRuntime();
    return installed?.version === extension.packageJSON.version && installed;
  });
  assert.match(runtime.node, /[\\/]node(?:js)?(?:\.exe)?$/i);
  console.log('AgentDeck bootstrapped and synchronized the companion runtime.');
  return { node: runtime.node, launcher: launcherPath() };
}

async function verifyRelayRuntime(extension, node, root) {
  const { DurableRelayJobs } = moduleAt(extension, 'runtime/relay/durable-jobs.js');
  const { FleetJobReader } = moduleAt(extension, 'runtime/sources/fleet.js');
  const workspace = join(root, 'extension host Relay fixture');
  const fleetDirectory = join(root, 'extension host Relay Fleet');
  await mkdir(workspace);
  const jobs = new DurableRelayJobs(process.env.AGENTDECK_HOME, fleetDirectory, {
    ...process.env, FLEET_DIR: fleetDirectory,
  });
  const jobId = await jobs.submit({
    provider: 'codex', workspace, executable: node,
    args: ['-e', 'console.log("Relay ran outside the extension host");'],
  });
  const fleet = new FleetJobReader(fleetDirectory);
  const finished = await eventually(async () => {
    const [job] = await fleet.readRelayJobs({ workspace, jobId });
    return job?.finishedAt && job;
  });
  assert.equal(finished.status, 'completed');
  assert.equal(finished.quiescence?.state, 'verified_stopped');
  const output = await readFile(join(workspace, '.worker-state', 'durable-jobs', 'runs', jobId, 'stdout.log'), 'utf8');
  assert.equal(output.trim(), 'Relay ran outside the extension host');
  console.log('AgentDeck submitted a Relay fixture from VS Code through the standalone runtime.');
}

module.exports = { verifyCore, verifyRelayRuntime, verifyRuntime };
