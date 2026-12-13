const assert = require('node:assert/strict');
const { mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const vscode = require('vscode');
const { eventually } = require('../helpers/fixture.cjs');
const { moduleAt } = require('./support.cjs');

async function verifyLiveSources(extension, codexContext, api, messages) {
  const { ANTIGRAVITY_HOME: antigravity, CODEX_HOME: codex, FLEET_DIR: fleet, AGENTDECK_HOME: runtime } = process.env;
  assert.ok(antigravity && codex && fleet && runtime, 'Use dedicated Antigravity, Codex, Fleet, and AgentDeck fixture roots');
  assert.ok(codexContext, 'Include a Codex context reading in the rollout fixture');
  const parent = '11111111-0000-0000-0000-000000000001';
  const child = '22222222-0000-0000-0000-000000000002';
  const started = Date.now() - 10_000;
  const time = offset => new Date(started + offset).toISOString();
  const codexParent = 'smoke-codex-parent';
  const codexChild = 'smoke-codex-child';
  const day = time(0).slice(0, 10);
  const rollouts = join(codex, 'sessions', ...day.split('-'));
  await mkdir(rollouts, { recursive: true });
  const writeRollout = (id, source, timestamp) => writeFile(join(rollouts, `rollout-${day}T08-00-00-${id}.jsonl`),
    JSON.stringify({ type: 'session_meta', ordinal: 0, timestamp, payload: { id, source } }) + '\n');
  await Promise.all([
    writeRollout(codexParent, 'vscode', time(0)),
    writeRollout(codexChild, { subagent: { thread_spawn: { parent_thread_id: codexParent } } }, time(1000)),
  ]);
  const transcript = async (id, rows) => {
    const logs = join(antigravity, 'brain', id, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    await writeFile(join(logs, 'transcript.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  };
  await Promise.all([
    transcript(parent, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Review the fixture build', created_at: time(0) },
      { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent' }], created_at: time(1000) },
      { type: 'GENERIC', content: `Subagent ${child}`, created_at: time(1200) },
    ]),
    transcript(child, [{ type: 'USER_INPUT', source: 'SYSTEM_MESSAGE', content: 'Inspect fixture subagent', created_at: time(1300) }]),
  ]);
  const jobs = join(fleet, 'jobs');
  await mkdir(jobs, { recursive: true });
  const seconds = Math.floor(started / 1000);
  const fleetPath = join(jobs, 'smoke-build.json');
  const job = {
    id: 'smoke-build', agent: 'shell', state: 'running', started: seconds, beat: seconds + 2, step: 1, total: 3,
  };
  await writeFile(fleetPath, JSON.stringify(job));
  const { storeEvent } = moduleAt(extension, 'runtime', 'event-store.js');
  const hook = { provider: 'antigravity', sourceEvent: 'PostToolUse', kind: 'agent.active', occurredAt: time(2000) };
  await storeEvent({ ...hook, sessionId: child }, runtime);
  const indexedTitle = 'Review fixture in D:\\Private workspace\\Repo';
  const codexIndex = join(codex, 'session_index.jsonl');
  await storeEvent({
    provider: 'codex', sessionId: codexContext.sessionId, sourceEvent: 'UserPromptSubmit', kind: 'agent.active',
    occurredAt: time(1000), projectLabel: 'Repo',
  }, runtime);
  const relayId = 'c'.repeat(16);
  const relayWorkspace = join(runtime, 'relay smoke workspace');
  const durableRunDir = join(relayWorkspace, '.worker-state', 'durable-jobs', 'runs', relayId);
  await mkdir(durableRunDir, { recursive: true });
  const relayMetadataPath = join(durableRunDir, 'meta.json');
  const relayMetadata = { id: relayId, agent: 'antigravity', owner: 'agentdeck-relay-v1',
    status: 'running', created_at: started, timeout_seconds: 0,
    stage_id: 'a'.repeat(16),
    requested_overrides: { model: 'fixture-model', reasoningEffort: 'high' },
    quiescence: { state: 'active', containment: 'windows_job_object_no_breakaway' } };
  const stageDirectory = join(relayWorkspace, '.worker-state', 'agentdeck-workspaces', relayMetadata.stage_id);
  await mkdir(stageDirectory, { recursive: true });
  const stageManifest = join(stageDirectory, 'stage.json');
  await writeFile(stageManifest, JSON.stringify({
    kind: 'agentdeck-relay-stage', version: 1, id: relayMetadata.stage_id, job_id: relayId,
    files: [{ path: 'example.txt', hash: null, mode: null }],
  }));
  await writeFile(relayMetadataPath, JSON.stringify(relayMetadata));
  const fixtureToken = 'ghp_abcdefghijklmnopqrstuvwxyz';
  const log = `private clipped prefix ${'x'.repeat(17_000)}\nWorker fixture output ${fixtureToken}\n`;
  await writeFile(join(durableRunDir, 'stdout.log'), log);
  await writeFile(join(durableRunDir, 'stderr.log'), 'Worker fixture stderr\n');
  await writeFile(join(jobs, `${relayId}.json`), JSON.stringify({
    jobId: relayId, workdir: relayWorkspace, durableRunDir, parentProvider: 'codex', parentSessionId: codexContext.sessionId,
  }));
  await storeEvent({ ...hook, sessionId: 'smoke-relay-worker', relayJobId: relayId }, runtime);

  const latestRows = () => messages.findLast(message => message.type === 'live:update');
  const relayRunningCount = () => messages.findLast(message => message.type === 'relay:runningCount')?.count;
  let createdIndex = false;
  try {
    await writeFile(codexIndex, JSON.stringify({ id: codexContext.sessionId, thread_name: indexedTitle }) + '\n', { flag: 'wx' });
    createdIndex = true;
    api.sendRequest({ type: 'tab:select', tab: 'live' });
    await eventually(() => latestRows()?.rows.some(row => row.sessionId === 'fleet:smoke-build') &&
      latestRows()?.rows.some(row => row.displayTitle === 'Review fixture in [path]'));
    await eventually(() => relayRunningCount() === 1, { message: 'Relay badge did not count the running job on the Live tab.' });
    const { rows: live, tree: liveTree } = latestRows();
    const children = live?.filter(row => row.sessionId === child) ?? [];
    assert.equal(children.length, 1);
    assert.equal(children[0].parentSessionId, parent);
    assert.equal(children[0].isSubagent, true);
    assert.equal(children[0].displayTitle, 'Inspect fixture subagent');
    const antigravityParent = live.find(row => row.sessionId === parent);
    assert.equal(antigravityParent?.source, 'agyfeed');
    assert.equal(antigravityParent?.displayTitle, 'Review the fixture build');
    const antigravityTree = liveTree.find(node => node.key === `antigravity:${parent}`);
    assert.deepEqual(antigravityTree?.children.map(node => node.key), [`antigravity:${child}`]);
    assert.deepEqual(live.find(row => row.sessionId === 'fleet:smoke-build').progress, { step: 1, total: 3 });
    console.log('AgentDeck published reconciled Antigravity subagents and Fleet progress to the Live webview.');
    const codexRow = live.find(row => row.provider === 'codex' && row.sessionId === codexContext.sessionId);
    assert.equal(codexRow?.contextPercent, codexContext.usedPercent);
    assert.equal(codexRow?.displayTitle, 'Review fixture in [path]');
    assert.equal(codexRow?.projectLabel, 'Repo');
    console.log('AgentDeck published the Codex thread title, project, and context to the Live webview.');
    const rolloutTree = liveTree.find(node => node.key === `codex:${codexParent}`);
    assert.deepEqual(rolloutTree?.children.map(node => node.key), [`codex:${codexChild}`]);
    console.log('AgentDeck published a Codex parent and worker from rollouts to the Live webview.');
    const relayRows = live.filter(row => row.relayJobId === relayId);
    assert.deepEqual(relayRows.map(row => [row.provider, row.sessionId, row.parentProvider, row.parentSessionId]), [
      ['antigravity', 'smoke-relay-worker', 'codex', codexContext.sessionId],
    ]);
    assert.ok(!live.some(row => row.sessionId === `fleet:${relayId}`));
    const codexTree = liveTree.find(node => node.key === `codex:${codexContext.sessionId}`);
    assert.deepEqual(codexTree?.children.map(node => node.key), ['antigravity:smoke-relay-worker']);
    console.log('AgentDeck published one reconciled Relay worker under its cross-provider parent.');

    await storeEvent({ provider: 'codex', sessionId: codexContext.sessionId, sourceEvent: 'Stop',
      kind: 'agent.finished', occurredAt: time(3000) }, runtime);
    const updatedLive = await eventually(() => {
      const update = latestRows();
      return update?.rows.some(row => row.provider === 'codex' && row.sessionId === codexContext.sessionId &&
        row.status === 'finished') && update.tree.some(node => node.key === 'antigravity:smoke-relay-worker') && update;
    }, { message: 'Live did not promote the running Relay worker after its Codex parent stopped.' });
    const detached = updatedLive.rows.filter(row => row.relayJobId === relayId);
    assert.equal(detached.length, 1);
    assert.equal(detached[0].detachedFromParent, true);

    await writeFile(fleetPath, JSON.stringify({ ...job, state: 'done', step: 3, beat: seconds + 3 }));
    const row = await eventually(() => latestRows()?.rows.find(row => row.sessionId === 'fleet:smoke-build' && row.status === 'finished'));
    api.sendRequest({ type: 'live:dismissSession', provider: row.provider, sessionId: row.sessionId, lastOccurredAt: row.last.occurredAt });
    await eventually(() => latestRows()?.rows.every(row => row.sessionId !== 'fleet:smoke-build'));
    console.log('AgentDeck removed a dismissed Fleet row from the Live webview payload.');

    const latestRelay = () => messages.findLast(message => message.type === 'relay:update');
    const liveRelay = await eventually(() => latestRelay()?.jobs?.find(job => job.jobId === relayId && job.cancelId));
    assert.equal(liveRelay.logSizes, undefined);
    assert.match(liveRelay.logsId, /^[a-f0-9]{16}$/);
    api.sendRequest({ type: 'tab:select', tab: 'relay' });
    const relay = await eventually(() => latestRelay()?.jobs?.find(job => job.jobId === relayId && job.logSizes));
    assert.deepEqual(latestRelay().jobs.map(job => job.jobId), [relayId]);
    assert.equal(relay.parentProvider, 'codex');
    assert.equal(relay.provider, 'antigravity');
    assert.equal(relay.workdirLabel, 'relay smoke workspace');
    assert.equal(relay.timeoutSeconds, 0);
    assert.equal(relay.status, 'running');
    assert.deepEqual(relay.requestedOverrides, { model: 'fixture-model', reasoningEffort: 'high' });
    assert.deepEqual(relay.quiescence, { state: 'active' });
    assert.equal(relay.canCancel, true);
    assert.deepEqual(relay.logSizes, [{ stream: 'stdout', bytes: Buffer.byteLength(log) },
      { stream: 'stderr', bytes: Buffer.byteLength('Worker fixture stderr\n') }]);
    api.sendRequest({ type: 'tab:select', tab: 'live' });
    const liveActions = await eventually(() => latestRelay()?.jobs?.find(job => job.jobId === relayId && !job.logSizes && job.cancelId));
    api.sendRequest({ type: 'relay:logs', jobId: relayId, logsId: liveActions.logsId });
    const logs = await eventually(() => messages.findLast(message =>
      message.type === 'relay:logsResult' && message.jobId === relayId));
    assert.equal(logs.outcome, 'opened');
    const logEditor = await eventually(() => {
      const editor = vscode.window.activeTextEditor;
      return editor?.document.uri.scheme === 'agentdeck-relay-logs' && editor;
    });
    const logText = logEditor.document.getText();
    assert.match(logText, /Earlier output omitted/);
    assert.match(logText, /Worker fixture output \[redacted\]/);
    assert.match(logText, /Worker fixture stderr/);
    assert.ok(!logText.includes(fixtureToken));
    assert.doesNotMatch(logText, /private clipped prefix/);
    assert.doesNotMatch(JSON.stringify(messages.filter(message => message.type.startsWith('relay:'))),
      /Worker fixture|stdout\.log|durableRunDir/);
    await vscode.window.tabGroups.close(vscode.window.tabGroups.activeTabGroup.activeTab);
    api.sendRequest({ type: 'relay:cancel', jobId: relayId, cancelId: liveActions.cancelId });
    const cancellation = await eventually(() => messages.findLast(message =>
      message.type === 'relay:cancelResult' && message.jobId === relayId));
    assert.equal(cancellation.outcome, 'requested');
    assert.equal(await readFile(join(durableRunDir, 'stop'), 'utf8'), '');
    const cancelling = await eventually(() => latestRelay()?.jobs?.find(job => job.jobId === relayId && job.status === 'cancelling'));
    assert.equal(cancelling.canCancel, undefined);
    const failedMetadata = { ...relayMetadata, status: 'failed', finished_at: Date.now(),
      runner: { pid: process.pid }, quiescence: { state: 'unknown' } };
    api.sendRequest({ type: 'tab:select', tab: 'live' });
    await writeFile(relayMetadataPath, JSON.stringify(failedMetadata));
    await eventually(() => relayRunningCount() === 0, { message: 'Relay badge did not clear the terminal job on the Live tab.' });
    api.sendRequest({ type: 'tab:select', tab: 'relay' });
    const workerless = await eventually(() => latestRelay()?.jobs?.find(job => job.jobId === relayId && job.status === 'failed'));
    assert.equal(workerless.recoverId, undefined);
    await writeFile(relayMetadataPath, JSON.stringify({ ...failedMetadata, worker: { pid: process.pid } }));
    const failed = await eventually(() => latestRelay()?.jobs?.find(job => job.jobId === relayId && job.recoverId));
    assert.equal(failed.reviewId, undefined);
    api.sendRequest({ type: 'relay:recover', jobId: relayId, recoverId: failed.recoverId });
    const recovery = await eventually(() => messages.findLast(message =>
      message.type === 'relay:recoverResult' && message.jobId === relayId));
    assert.equal(recovery.outcome, 'blocked', 'Recovery must reject a live runner');
    await writeFile(relayMetadataPath, JSON.stringify({ ...relayMetadata, status: 'cancelled', finished_at: Date.now(),
      quiescence: { state: 'verified_stopped', containment: 'windows_job_object_no_breakaway', scope: 'job_object' } }));
    const stopped = await eventually(() => latestRelay()?.jobs?.find(job => job.jobId === relayId && job.status === 'cancelled'));
    assert.deepEqual(stopped.quiescence, { state: 'verified_stopped', scope: 'job_object' });
    assert.match(stopped.reviewId, /^[a-f0-9]{16}$/);
    api.sendRequest({ type: 'relay:review', jobId: relayId, reviewId: stopped.reviewId });
    const review = await eventually(() => messages.findLast(message =>
      message.type === 'relay:reviewResult' && message.jobId === relayId));
    assert.equal(review.outcome, 'unavailable', 'A synthetic stop report cannot open a stage diff');
    api.sendRequest({ type: 'relay:apply', jobId: relayId, reviewId: stopped.reviewId });
    const apply = await eventually(() => messages.findLast(message =>
      message.type === 'relay:applyResult' && message.jobId === relayId));
    assert.equal(apply.outcome, 'unavailable', 'A synthetic stop report cannot authorize an apply');
    api.sendRequest({ type: 'relay:abandon', jobId: relayId, reviewId: stopped.reviewId });
    const abandon = await eventually(() => messages.findLast(message =>
      message.type === 'relay:abandonResult' && message.jobId === relayId));
    assert.equal(abandon.outcome, 'unavailable', 'A synthetic stop report cannot authorize abandonment');
    await readFile(stageManifest);
    await rm(stageManifest);
    await eventually(() => latestRelay()?.jobs?.some(job => job.jobId === relayId && !job.reviewId));
    const { RelayReview } = moduleAt(extension, 'extension/relay-review.js');
    const diff = new RelayReview({
      inspect: async () => ({ status: 'verified_stopped', updated: ['example.txt'], missing: [], drifted: [] }),
      reviewFile: async () => ({ status: 'available', before: 'original example', after: 'staged example',
        beforeMode: 0o644, afterMode: 0o644, originalDrifted: false }),
    }, async paths => paths[0]);
    try {
      assert.equal(await diff.open(async () => ({ workspace: relayWorkspace, stageId: relayMetadata.stage_id, jobId: relayId })), 'opened');
      const tab = await eventually(() => {
        const active = vscode.window.tabGroups.activeTabGroup.activeTab;
        return active?.input instanceof vscode.TabInputTextDiff && active;
      });
      const { original, modified } = tab.input;
      assert.equal(original.scheme, 'agentdeck-relay-review');
      assert.equal(modified.scheme, 'agentdeck-relay-review');
      assert.equal((await vscode.workspace.openTextDocument(original)).getText(), 'original example');
      assert.equal((await vscode.workspace.openTextDocument(modified)).getText(), 'staged example');
      await vscode.window.tabGroups.close(tab);
    } finally {
      diff.dispose();
    }
    console.log('AgentDeck opened logs and requested cancellation from Live and tracked the outcome in Relay.');
  } finally {
    if (createdIndex) await rm(codexIndex);
  }
}

async function verifyActivity(extension, api, messages) {
  const { storeEvent } = moduleAt(extension, 'runtime/event-store.js');
  const { routeAgentEvent } = moduleAt(extension, 'runtime/alerts/router.js');
  const directory = join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'smoke');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'view-smoke.jsonl'),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Summarize the build for reader@example.test' } }));
  const rows = [
    { provider: 'claude', sessionId: 'view-smoke', kind: 'agent.finished', sourceEvent: 'Stop' },
    { provider: 'cursor', sessionId: 'cursor-smoke', kind: 'agent.finished', sourceEvent: 'stop' },
    { provider: 'kimi', sessionId: 'kimi-smoke', kind: 'agent.needsInput', sourceEvent: 'PermissionRequest' },
  ];
  for (const row of rows) {
    const event = { ...row, occurredAt: new Date().toISOString() };
    await storeEvent(event);
    await routeAgentEvent(event);
  }
  const { checkLowQuota } = moduleAt(extension, 'runtime/quota-low.js');
  const now = Date.now();
  await checkLowQuota({ provider: 'claude', status: 'available', observedAt: new Date(now).toISOString(),
    windows: [{ kind: 'secondary', usedPercent: 96, durationMinutes: 10_080,
      resetsAt: new Date(now + 4 * 24 * 60 * 60_000).toISOString() }],
  }, process.env.CLAUDE_CONFIG_DIR);
  api.sendRequest({ type: 'tab:select', tab: 'alerts' });
  await eventually(() => {
    const alerts = messages.findLast(message => message.type === 'alerts:update');
    const live = messages.findLast(message => message.type === 'live:update');
    return rows.every(row => live?.rows.some(session => session.sessionId === row.sessionId)) &&
      rows.every(row => alerts?.snapshot.history.some(record => record.event.sessionId === row.sessionId)) &&
      alerts?.snapshot.settings.lowQuota && alerts.snapshot.history.some(record => record.category === 'lowQuota' &&
        record.event.provider === 'claude' && record.event.window === 'weekly' && record.event.thresholdLeft === 5);
  });
  console.log('AgentDeck published Claude, Cursor, and Kimi activity and alerts.');

  const config = vscode.workspace.getConfiguration('agentDeck.live');
  const privacy = vscode.workspace.getConfiguration('agentDeck.privacy');
  const previousMask = privacy.inspect('maskEmails').globalValue;
  const target = vscode.ConfigurationTarget.Global;
  const liveTitle = () => messages.findLast(message => message.type === 'live:update')?.rows
    .find(row => row.sessionId === 'view-smoke')?.displayTitle;
  await config.update('showChatTitles', false, target);
  try {
    api.sendRequest({ type: 'tab:select', tab: 'live' });
    await eventually(() => messages.some(message => message.type === 'live:clearTitles'));
    await config.update('showChatTitles', undefined, target);
    await eventually(() => liveTitle() === 'Summarize the build for [email]');
    await privacy.update('maskEmails', false, target);
    await eventually(() => liveTitle() === 'Summarize the build for reader@example.test');
    await privacy.update('maskEmails', true, target);
    await eventually(() => liveTitle() === 'Summarize the build for [email]');
  } finally {
    await privacy.update('maskEmails', previousMask, target);
    await config.update('showChatTitles', undefined, target);
  }
  console.log('AgentDeck applied chat-title settings and masked the fixture email.');
}

module.exports = { verifyActivity, verifyLiveSources };
