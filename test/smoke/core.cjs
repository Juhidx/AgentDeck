const assert = require('node:assert/strict');
const { mkdir, readdir, readFile, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const vscode = require('vscode');
const { eventually } = require('../helpers/fixture.cjs');
const { moduleAt, refreshProfiles } = require('./support.cjs');

async function verifyCore(api, messages, root, upgrading) {
  const diagnostics = join(process.env.AGENTDECK_HOME, 'diagnostics');
  const failure = { component: 'hook', provider: 'claude', occurredAt: '2026-07-01T10:00:00.000Z', code: 'EACCES' };
  await mkdir(diagnostics, { recursive: true });
  await writeFile(join(diagnostics, 'hook.json'), JSON.stringify({ ...failure, message: 'fixture-private-payload' }));
  await writeFile(join(diagnostics, 'quota-reset-watcher.json'), '{"phase":');
  const report = await vscode.commands.executeCommand('agentDeck.showDiagnostics');
  assert.deepEqual(report.backgroundFailures, [failure]);
  assert.deepEqual(report.codex, { credentialStore: 'file', accountsManager: 'inactive' });
  assert.equal(report.antigravity.credentialStore, 'hub-managed');
  assert.equal(report.extensions.length, 5);
  assert.equal(report.providers.find(row => row.provider === 'copilot').quota, 'disabled');
  assert.equal(report.providers.find(row => row.provider === 'kimi').quota, 'unsupported');
  assert.doesNotMatch(JSON.stringify(report), /auth\.json|fixture-|agentdeck home/i);

  const hookStatus = () => messages.findLast(message => message.type === 'quotas:hookStatus')?.providers;
  const expectedHookStatus = upgrading ? 'configured' : 'needs-setup';
  assert.deepEqual(await eventually(hookStatus), { cursor: expectedHookStatus, kimi: expectedHookStatus });
  api.sendRequest({ type: 'ui:openHookSetup' });
  const hookGuide = await eventually(() => vscode.window.tabGroups.all.flatMap(group => group.tabs)
    .find(tab => tab.input instanceof vscode.TabInputWebview && tab.label.includes('HOOK-MIGRATION')));
  await vscode.window.tabGroups.close(hookGuide);
  const cursorConfig = join(process.env.CURSOR_HOME, 'hooks.json');
  const savedCursorConfig = upgrading ? await readFile(cursorConfig) : undefined;
  await writeFile(cursorConfig, '{"hooks":');
  try {
    api.sendRequest({ type: 'quotas:refresh' });
    await eventually(() => hookStatus()?.cursor === 'unreadable');
    assert.equal(hookStatus().kimi, expectedHookStatus);
    assert.equal(await readFile(cursorConfig, 'utf8'), '{"hooks":');
  } finally {
    if (savedCursorConfig) await writeFile(cursorConfig, savedCursorConfig);
    else await rm(cursorConfig);
  }

  const snapshot = await vscode.commands.executeCommand('agentDeck.refresh');
  assert.equal((await vscode.commands.executeCommand('agentDeck.showDiagnostics')).providers
    .find(row => row.provider === 'codex').quota, 'available');
  const settings = vscode.workspace.getConfiguration('agentDeck');
  assert.equal(settings.inspect('statusBar.format').globalValue, 'compact');
  assert.equal(settings.inspect('copilot.enable').globalValue, false);
  assert.equal(settings.inspect('refresh.activeIntervalMs').globalValue, 300_000);
  assert.equal(vscode.workspace.getConfiguration('quotaNexus').inspect('statusBar.format').globalValue, 'compact');
  if (process.env.AGENTDECK_SMOKE_QUOTA_NEXUS_HISTORY === '1') {
    await api.historyImport;
    const historyDirectory = join(process.env.AGENTDECK_HOME, 'quotas', 'history');
    const files = await readdir(historyDirectory);
    const archive = files.find(name => /^quota-nexus-[0-9a-f]{64}\.json$/.test(name));
    assert.ok(archive, 'The first-run migration did not produce a Quota Nexus archive.');
    const { series } = JSON.parse(await readFile(join(historyDirectory, archive), 'utf8'));
    assert.equal(series[0].provider, 'codex');
    assert.equal(series[0].samples[0][1], 24);
  }
  assert.equal(snapshot.status, 'available');
  assert.equal(snapshot.windows[0].usedPercent, 42);
  assert.equal(snapshot.context.active.usedPercent, 25);
  assert.equal(snapshot.context.active.usedTokens, 50_000);
  assert.equal(snapshot.context.active.model, 'gpt-fixture');
  assert.equal(snapshot.context.active.reasoningEffort, 'high');
  assert.equal(snapshot.context.conversations.length, 2);
  const profiles = await refreshProfiles();
  assert.deepEqual(profiles.codex, snapshot);
  assert.deepEqual(profiles.claude.windows.map(window => window.usedPercent), [65, 89]);
  assert.equal(profiles.claude.context.usedPercent, 37);
  assert.equal(profiles.claude.context.usedTokens, 74_000);
  assert.equal(profiles.claude.context.model, 'Sonnet 4.6');
  assert.equal(profiles.claude.context.reasoningEffort, 'high');
  assert.equal(profiles.antigravity.provider, 'antigravity');
  assert.equal(profiles.copilot, undefined);
  const display = vscode.workspace.getConfiguration('agentDeck.display');
  const previousMode = display.inspect('percentMode').globalValue;
  assert.equal(display.get('percentMode'), 'used');
  try {
    const first = messages.length;
    api.sendRequest({ type: 'ui:togglePercentMode' });
    await eventually(() => messages.slice(first).some(message => message.type === 'ui:percentModeSaved'));
    await eventually(() => messages.findLast(message => message.type === 'quotas:display')?.percentMode === 'left');
    assert.equal(vscode.workspace.getConfiguration('agentDeck.display').get('percentMode'), 'left');
    assert.equal(await vscode.commands.executeCommand('agentDeck.togglePercentMode'), 'used');
    await eventually(() => messages.findLast(message => message.type === 'quotas:display')?.percentMode === 'used');
  } finally {
    await display.update('percentMode', previousMode, vscode.ConfigurationTarget.Global);
  }
  const alertFile = join(process.env.AGENTDECK_HOME, 'alerts.json');
  api.sendRequest({ type: 'alerts:toggleSnooze', minutes: 15 });
  const quiet = await eventually(() => messages.findLast(message => message.type === 'alerts:quiet' && message.settings.snoozedUntil));
  assert.equal(quiet.settings.muted, false);
  assert.equal(JSON.parse(await readFile(alertFile, 'utf8')).settings.snoozedUntil, quiet.settings.snoozedUntil);
  assert.equal(await vscode.commands.executeCommand('agentDeck.snoozeAlerts'), false);
  assert.equal(JSON.parse(await readFile(alertFile, 'utf8')).settings.snoozedUntil, undefined);
  api.sendRequest({ type: 'alerts:toggleSnooze', indefinite: true });
  await eventually(() => messages.findLast(message =>
    message.type === 'alerts:quiet' && message.settings.snoozedUntil === 'indefinite'));
  assert.equal(JSON.parse(await readFile(alertFile, 'utf8')).settings.snoozedUntil, 'indefinite');
  assert.equal(await vscode.commands.executeCommand('agentDeck.snoozeAlerts'), false);
  assert.equal(JSON.parse(await readFile(alertFile, 'utf8')).settings.snoozedUntil, undefined);
  assert.equal(await vscode.commands.executeCommand('agentDeck.snoozeAlerts'), true);
  try {
    assert.equal(JSON.parse(await readFile(alertFile, 'utf8')).settings.muted, true);
  } finally {
    assert.equal(await vscode.commands.executeCommand('agentDeck.snoozeAlerts'), false);
  }
  assert.equal(JSON.parse(await readFile(alertFile, 'utf8')).settings.muted, false);

  for (const [index, relayJob] of [false, true].entries()) {
    const requestId = `00000000-0000-4000-8000-00000000000${index}`;
    api.sendRequest({ type: 'alerts:patchSettings', requestId, patch: { relayJob } });
    const result = await eventually(() => messages.find(message => message.type === 'alerts:settingsResult' && message.requestId === requestId));
    assert.equal(result.outcome, 'saved');
    assert.equal(JSON.parse(await readFile(alertFile, 'utf8')).settings.relayJob, relayJob);
  }
  const invalidPatchId = '00000000-0000-4000-8000-000000000002';
  api.sendRequest({ type: 'alerts:patchSettings', requestId: invalidPatchId, patch: { relayJob: 'invalid' } });
  const rejectedPatch = await eventually(() => messages.find(message =>
    message.type === 'alerts:settingsResult' && message.requestId === invalidPatchId));
  assert.equal(rejectedPatch.outcome, 'failed');
  assert.equal(JSON.parse(await readFile(alertFile, 'utf8')).settings.relayJob, true);

  const codex = messages.findLast(message => message.type === 'quotas:profile' && message.snapshot.provider === 'codex');
  assert.equal(codex.snapshot.pace.primary.burnRatePerHour, 24);
  assert.deepEqual(codex.snapshot.pace.primary.forecast, { kind: 'lasts' });
  await eventually(() => messages.some(message => message.type === 'quotas:contextTitles' &&
    message.provider === 'codex' && message.titles[snapshot.context.active.sessionId] === 'Review usage for [email]'));
  const verifyMasking = async (enabled, title) => {
    const first = messages.length;
    api.sendRequest({ type: 'ui:toggleMaskEmails' });
    await eventually(() => messages.slice(first).some(message => message.type === 'ui:maskEmailsSaved'));
    assert.equal(vscode.workspace.getConfiguration('agentDeck.privacy').get('maskEmails'), enabled);
    await eventually(() => messages.slice(first).some(message => message.type === 'quotas:contextTitles' &&
      message.provider === 'codex' && message.titles[snapshot.context.active.sessionId] === title));
  };
  await verifyMasking(false, 'Review usage for reader@example.test');
  await verifyMasking(true, 'Review usage for [email]');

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
      return unreadableProfile >= 0 && messages.slice(unreadableProfile + 1)
        .some(message => message.type === 'quotas:update' && message.updatedAt && !message.targeted);
    });
  } finally {
    process.env.CODEX_HOME = previous;
  }
  const recovered = await vscode.commands.executeCommand('agentDeck.refresh');
  assert.equal(recovered.windows[0].usedPercent, 42);
  api.sendRequest({ type: 'ui:openSettings' });
  const settingsTab = await eventually(() => {
    const active = vscode.window.tabGroups.activeTabGroup.activeTab;
    return active?.label === 'Settings' ? active : undefined;
  }, { message: 'Sidebar settings did not open the VS Code Settings tab.' });
  await vscode.window.tabGroups.close(settingsTab);
  console.log('AgentDeck verified quota readings, pace, masked context titles, refresh recovery, and sidebar settings.');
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

async function verifyRelayRuntime(extension, node, root, api, messages) {
  const { defaultHookMigrationService } = moduleAt(extension, 'runtime/hooks/config.js');
  await defaultHookMigrationService.configure('cursor', 'apply');
  await defaultHookMigrationService.configure('kimi', 'apply');
  api.sendRequest({ type: 'quotas:refresh' });
  await eventually(() => {
    const status = messages.findLast(message => message.type === 'quotas:hookStatus')?.providers;
    return status?.cursor === 'configured' && status.kimi === 'configured';
  });

  const { DurableRelayJobs } = moduleAt(extension, 'runtime/relay/durable-jobs.js');
  const { FleetJobReader } = moduleAt(extension, 'runtime/sources/fleet.js');
  const workspace = join(root, 'extension host Relay fixture');
  const fleetDirectory = process.env.FLEET_DIR;
  const workerOutput = 'Relay ran outside the extension host';
  await mkdir(workspace);
  const jobs = new DurableRelayJobs(process.env.AGENTDECK_HOME, fleetDirectory, {
    ...process.env, FLEET_DIR: fleetDirectory,
  });
  const jobId = await jobs.submit({
    provider: 'codex', workspace, executable: node,
    args: ['-e', `console.log(${JSON.stringify(workerOutput)});`],
  });
  const fleet = new FleetJobReader(fleetDirectory);
  const finished = await eventually(async () => {
    const [job] = await fleet.readRelayJobs({ workspace, jobId });
    return job?.finishedAt && job;
  });
  assert.equal(finished.status, 'completed');
  assert.equal(finished.quiescence?.state, 'verified_stopped');
  const output = await readFile(join(workspace, '.worker-state', 'durable-jobs', 'runs', jobId, 'stdout.log'), 'utf8');
  assert.equal(output.trim(), workerOutput);

  api.sendRequest({ type: 'tab:select', tab: 'relay' });
  const health = await eventually(() => messages.findLast(message => message.type === 'relay:healthUpdate'));
  assert.deepEqual(health.adapters.map(adapter => adapter.route), ['codex', 'claude', 'agy', 'copilot', 'kimi']);
  assert.doesNotMatch(JSON.stringify(health), /launcher\.cjs|auth\.json/i);
  const publishedJob = await eventually(() => messages.findLast(message => message.type === 'relay:update')?.jobs
    ?.find(job => job.jobId === jobId && job.status === 'completed'), { message: 'Relay did not publish the completed job.' });
  assert.equal(publishedJob.provider, 'codex');
  assert.equal(publishedJob.workdirLabel, 'extension host Relay fixture');
  assert.equal(publishedJob.quiescence?.state, 'verified_stopped');
  assert.ok(publishedJob.logsId);
  const payload = JSON.stringify(publishedJob);
  assert.ok(!payload.includes(workerOutput));
  assert.ok(!payload.includes(JSON.stringify(root).slice(1, -1)));

  const latestAlert = await eventually(() => messages.findLast(message =>
    message.type === 'alerts:strip' && message.latest?.jobId === jobId)?.latest,
  { message: 'Relay outcome did not reach the pinned alert strip from the Relay tab.' });
  api.sendRequest({ type: 'tab:select', tab: 'alerts' });
  const outcomes = await eventually(() => {
    const snapshot = messages.findLast(message => message.type === 'alerts:update')?.snapshot;
    const matching = snapshot?.history.filter(record => record.event.jobId === jobId);
    return matching?.length && matching;
  }, { message: 'Alerts did not publish the Relay outcome.' });
  assert.equal(outcomes.length, 1);
  const [{ category, delivery, event }] = outcomes;
  assert.equal(category, 'relayJob');
  assert.equal(delivery, 'disabled');
  assert.deepEqual(latestAlert, event);
  assert.deepEqual(event, {
    kind: 'relay.job', occurredAt: finished.finishedAt, provider: 'codex', jobId, route: 'codex', status: 'completed',
  });
  console.log('AgentDeck verified detached Relay completion in the VS Code Relay and Alerts tabs.');

  const shutdownJobId = await jobs.submit({
    provider: 'codex', workspace, executable: node,
    args: ['-e', [
      'const { existsSync, writeFileSync } = require("node:fs");',
      'const deadline = setTimeout(() => process.exit(1), 60_000);',
      'const wait = setInterval(() => {',
      '  if (!existsSync("release-after-vscode")) return;',
      '  clearInterval(wait); clearTimeout(deadline);',
      '  console.log("Relay finished after VS Code exited");',
      '}, 50);',
      'writeFileSync("relay-worker-ready", "", { flag: "wx" });',
    ].join('\n')],
  });
  await eventually(async () => {
    const [active] = await fleet.readRelayJobs({ workspace, jobId: shutdownJobId });
    if (active?.status !== 'running') return;
    return readFile(join(workspace, 'relay-worker-ready')).then(() => active, error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }, { message: 'Relay worker did not start before VS Code shutdown.' });
  await writeFile(join(workspace, 'relay-after-host'), shutdownJobId, { flag: 'wx' });
}

module.exports = { verifyCore, verifyRelayRuntime, verifyRuntime };
