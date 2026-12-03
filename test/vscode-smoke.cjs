const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { setTimeout } = require('node:timers/promises');
const { promisify } = require('node:util');
const vscode = require('vscode');

exports.run = async function () {
  const fetchNetwork = global.fetch;
  global.fetch = (input, options) => {
    assert.equal(new URL(input).hostname, '127.0.0.1', 'Use a fixture for provider requests');
    return fetchNetwork(input, options);
  };
  try {
    await verifyExtension();
  } finally {
    global.fetch = fetchNetwork;
  }
};

async function verifyExtension() {
  const extension = vscode.extensions.getExtension('juhidx.agentdeck');
  assert.ok(extension, 'AgentDeck should be installed in the test host');
  await extension.activate();
  assert.equal(extension.isActive, true);
  const accountReport = await vscode.commands.executeCommand('agentDeck.showDiagnostics');
  assert.deepEqual(accountReport.codex, { credentialStore: 'file', accountsManager: 'inactive' });
  assert.equal(accountReport.antigravity.credentialStore, 'hub-managed');
  assert.doesNotMatch(JSON.stringify(accountReport), /auth\.json|fixture-|agentdeck home/i);
  console.log('AgentDeck published redacted account diagnostics in VS Code.');

  let companion;
  if (process.env.AGENTDECK_SMOKE_BOOTSTRAP === '1') {
    const { installedRuntime, launcherPath } = loadedModule(extension, 'dist', 'runtime', 'install.js');
    let runtime;
    for (let attempt = 0; attempt < 40 && !runtime; attempt++) {
      runtime = await installedRuntime();
      if (!runtime) await setTimeout(150);
    }
    assert.ok(runtime, 'Extension should install the companion into the fixture home');
    assert.match(runtime.node, /[\\/]node(?:js)?(?:\.exe)?$/i);
    assert.match(await readFile(launcherPath(), 'utf8'), /current\.json/);
    companion = { node: runtime.node, launcher: launcherPath() };
    console.log('AgentDeck bootstrapped the companion with standalone Node.');
    if (process.env.AGENTDECK_SMOKE_ACCOUNTS === '1') await verifyAccountImport(runtime.node, launcherPath());
  }

  let restoreQuotaUpdate;
  let claudeReading;
  let codexPace;
  if (process.env.AGENTDECK_SMOKE_CLAUDE === '1' || process.env.AGENTDECK_SMOKE_PACE === '1') {
    const { Dashboard } = loadedModule(extension, 'dist', 'extension', 'dashboard.js');
    const update = Dashboard.prototype.update;
    Dashboard.prototype.update = function (snapshot, ...args) {
      if (snapshot.provider === 'claude') claudeReading = snapshot;
      update.call(this, snapshot, ...args);
      if (snapshot.provider === 'codex') codexPace = this.quotas.get('codex')?.pace?.primary;
    };
    restoreQuotaUpdate = () => { Dashboard.prototype.update = update; };
  }
  let snapshot;
  try {
    snapshot = await vscode.commands.executeCommand('agentDeck.refresh');
  } finally {
    restoreQuotaUpdate?.();
  }
  assert.equal(snapshot.status, 'available');
  assert.equal(snapshot.windows[0].usedPercent, 42);
  const allQuotas = await refreshProfiles();
  assert.deepEqual(allQuotas.codex, snapshot);
  assert.equal(allQuotas.claude.provider, 'claude');
  assert.equal(allQuotas.antigravity.provider, 'antigravity');
  if (process.env.AGENTDECK_SMOKE_COPILOT === '1') {
    await verifyCopilot(extension, allQuotas.copilot);
  }
  if (process.env.AGENTDECK_SMOKE_ANTIGRAVITY === '1') {
    await verifyAntigravity(extension, allQuotas.antigravity);
  }
  if (process.env.AGENTDECK_SMOKE_USAGE_GRANTS === '1') {
    await verifyUsageGrants(allQuotas);
  }
  if (process.env.AGENTDECK_SMOKE_CODEX_CONTEXT === '1') {
    assert.equal(snapshot.context.active.usedPercent, 25);
    assert.equal(snapshot.context.active.usedTokens, 50_000);
    assert.equal(snapshot.context.conversations.length, 2);
    console.log('AgentDeck published Codex context for two local conversations.');
  }
  if (process.env.AGENTDECK_SMOKE_CLAUDE === '1') {
    assert.equal(claudeReading?.status, 'available');
    assert.deepEqual(claudeReading.windows.map(window => window.usedPercent), [65, 89]);
    assert.equal(claudeReading.context?.usedPercent, 37);
    console.log('AgentDeck published Claude Code limits and context from the local status line.');
  }
  if (process.env.AGENTDECK_SMOKE_PACE === '1') {
    assert.ok(codexPace?.elapsedPercent > 0 && codexPace.elapsedPercent < 100);
    assert.equal(codexPace.burnRatePerHour, 24);
    assert.deepEqual(codexPace.forecast, { kind: 'lasts' });
    console.log('AgentDeck published Codex quota pace and burn-rate forecast.');
  }
  const messages = [];
  let restoreActivity;
  let activityPanel;
  if (process.env.AGENTDECK_SMOKE_ACTIVITY === '1') {
    const { ActivityPanel } = loadedModule(extension, 'dist', 'extension', 'activity.js');
    const setVisible = ActivityPanel.prototype.setVisible;
    const wrapped = new WeakSet();
    ActivityPanel.prototype.setVisible = function (visible) {
      if (visible && !wrapped.has(this)) {
        activityPanel = this;
        wrapped.add(this);
        const send = this.send;
        this.send = message => { messages.push(message); send(message); };
      }
      setVisible.call(this, visible);
      if (visible) this.selectTab('alerts');
    };
    restoreActivity = () => { ActivityPanel.prototype.setVisible = setVisible; };
  }
  if (process.env.AGENTDECK_SMOKE_LIVE_SOURCES === '1') {
    await verifyLiveSources(extension, snapshot.context?.active);
    activityPanel?.selectTab('alerts');
  } else {
    await vscode.commands.executeCommand('agentDeck.open');
  }
  console.log('AgentDeck extension activation, quota refresh, and dashboard command passed.');

  if (process.env.AGENTDECK_SMOKE_CODEX_TITLES === '1') {
    const { ActivityPanel } = loadedModule(extension, 'dist', 'extension', 'activity.js');
    const readTitles = ActivityPanel.prototype.readTitles;
    let title;
    ActivityPanel.prototype.readTitles = async function (candidates) {
      const titles = await readTitles.call(this, candidates);
      title ??= titles?.get(`codex:${snapshot.context.active.sessionId}`);
      return titles;
    };
    try {
      await vscode.commands.executeCommand('agentDeck.refresh');
      for (let attempt = 0; attempt < 40 && !title; attempt++) await setTimeout(150);
      assert.equal(title, 'Review usage for [email]');
      assert.equal(snapshot.context.active.displayTitle, undefined);
      console.log('AgentDeck resolved a masked Codex context title without changing the quota snapshot.');
    } finally {
      ActivityPanel.prototype.readTitles = readTitles;
    }
  }

  if (restoreActivity) {
    try {
      for (let attempt = 0; attempt < 40; attempt++) {
        if (messages.some(message => message.type === 'live:update') && messages.some(message => message.type === 'alerts:update')) break;
        await setTimeout(150);
      }
      const live = messages.find(message => message.type === 'live:update');
      const alerts = messages.find(message => message.type === 'alerts:update');
      assert.ok(live?.rows.some(row => row.sessionId === 'view-smoke' && row.status === 'finished'));
      assert.ok(alerts?.snapshot.history.some(record => record.event.sessionId === 'view-smoke'));
      console.log('AgentDeck webview received Live sessions and Alerts history from the packaged runtime.');

      if (process.env.AGENTDECK_SMOKE_LOW_QUOTA === '1') {
        assert.equal(alerts.snapshot.settings.lowQuota, true);
        assert.ok(alerts.snapshot.history.some(record => record.category === 'lowQuota' &&
          record.event.provider === 'claude' && record.event.window === 'weekly' && record.event.thresholdLeft === 5));
        console.log('AgentDeck published the low-quota category and critical Claude quota alert.');
      }

      if (process.env.AGENTDECK_SMOKE_CURSOR === '1') {
        assert.ok(live.rows.some(row => row.provider === 'cursor' && row.sessionId === 'cursor-smoke' && row.status === 'finished'));
        assert.ok(alerts.snapshot.history.some(record => record.event.provider === 'cursor' && record.event.sessionId === 'cursor-smoke'));
        console.log('AgentDeck published the packaged Cursor session and completion alert.');
      }
      if (process.env.AGENTDECK_SMOKE_KIMI === '1') {
        assert.ok(live.rows.some(row => row.provider === 'kimi' && row.sessionId === 'kimi-smoke' && row.status === 'waiting'));
        assert.ok(alerts.snapshot.history.some(record => record.event.provider === 'kimi' && record.category === 'input' && record.event.sessionId === 'kimi-smoke'));
        console.log('AgentDeck published the packaged Kimi session and approval alert.');
      }

      if (process.env.AGENTDECK_SMOKE_TITLES === '1') {
        assert.ok(activityPanel, 'The packaged dashboard should have an activity panel');
        const config = vscode.workspace.getConfiguration('agentDeck.live');
        const target = vscode.ConfigurationTarget.Global;
        const originalTitleSetting = config.inspect('showChatTitles')?.globalValue;
        try {
          await config.update('showChatTitles', undefined, target);
          activityPanel.selectTab('live');
          let found;
          for (let attempt = 0; attempt < 40; attempt++) {
            const message = messages.findLast(message => message.type === 'live:update');
            found = message?.rows.find(row => row.sessionId === 'view-smoke')?.displayTitle;
            if (found) break;
            await setTimeout(150);
          }
          assert.equal(found, 'Summarize the build for [email]');
          console.log('AgentDeck published a masked chat title with the default VS Code setting.');
        } finally {
          await config.update('showChatTitles', originalTitleSetting, target);
        }
      }
    } finally {
      restoreActivity();
    }
  }

  const quotaCache = loadedModule(extension, 'dist', 'runtime', 'quota-cache.js');
  const original = quotaCache.sharedCodexQuotas;
  try {
    quotaCache.sharedCodexQuotas = async () => { throw new Error('Simulated quota failure'); };
    assert.deepEqual(await vscode.commands.executeCommand('agentDeck.refresh'), { provider: 'codex', status: 'unreadable' });
  } finally {
    quotaCache.sharedCodexQuotas = original;
  }
  const recovered = await vscode.commands.executeCommand('agentDeck.refresh');
  assert.equal(recovered.windows[0].usedPercent, 42);
  console.log('AgentDeck published a refresh failure and recovered on retry.');

  if (process.env.AGENTDECK_SMOKE_SAVED_QUOTAS === '1') {
    assert.ok(companion, 'Bootstrap the companion for saved-account smoke tests');
    await verifySavedQuotas(extension, companion);
  }

  if (process.env.AGENTDECK_SMOKE_SYNC === '1') {
    const pointer = join(process.env.AGENTDECK_HOME, 'runtime', 'current.json');
    for (let attempt = 0; attempt < 30; attempt++) {
      const installed = JSON.parse(await readFile(pointer, 'utf8'));
      if (installed.version === extension.packageJSON.version) {
        console.log('AgentDeck activation synchronized the installed runtime.');
        return;
      }
      await setTimeout(200);
    }
    assert.fail('VS Code did not synchronize the installed runtime');
  }
}

async function verifyLiveSources(extension, codexContext) {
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
    transcript(child, [{ type: 'USER_INPUT', source: 'SYSTEM_MESSAGE', content: 'Private fixture instructions', created_at: time(1300) }]),
  ]);
  const jobs = join(fleet, 'jobs');
  await mkdir(jobs, { recursive: true });
  const seconds = Math.floor(started / 1000);
  const fleetPath = join(jobs, 'smoke-build.json');
  const job = {
    id: 'smoke-build', agent: 'shell', state: 'running', started: seconds, beat: seconds + 2, step: 1, total: 3,
  };
  await writeFile(fleetPath, JSON.stringify(job));
  const { storeEvent } = loadedModule(extension, 'dist', 'runtime', 'event-store.js');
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
  await writeFile(join(durableRunDir, 'meta.json'), JSON.stringify({
    id: relayId, agent: 'agy', status: 'running', created_at: started,
  }));
  await writeFile(join(jobs, `${relayId}.json`), JSON.stringify({
    jobId: relayId, workdir: relayWorkspace, durableRunDir, parentProvider: 'codex', parentSessionId: codexContext.sessionId,
  }));
  await storeEvent({ ...hook, sessionId: 'smoke-relay-worker', relayJobId: relayId }, runtime);

  const { ActivityPanel } = loadedModule(extension, 'dist', 'extension', 'activity.js');
  const setVisible = ActivityPanel.prototype.setVisible;
  const wrapped = new WeakSet();
  let live;
  let liveTree;
  let panel;
  ActivityPanel.prototype.setVisible = function (visible) {
    if (visible && !wrapped.has(this)) {
      panel = this;
      wrapped.add(this);
      const send = this.send;
      this.send = message => {
        if (message.type === 'live:update') {
          live = message.rows;
          liveTree = message.tree;
        }
        send(message);
      };
    }
    setVisible.call(this, visible);
    if (visible) this.selectTab('live');
  };
  let createdIndex = false;
  try {
    await writeFile(codexIndex, JSON.stringify({ id: codexContext.sessionId, thread_name: indexedTitle }) + '\n', { flag: 'wx' });
    createdIndex = true;
    await vscode.commands.executeCommand('agentDeck.open');
    for (let attempt = 0; attempt < 40 && !live?.some(row => row.sessionId === 'fleet:smoke-build'); attempt++) await setTimeout(150);
    const children = live?.filter(row => row.sessionId === child) ?? [];
    assert.equal(children.length, 1);
    assert.equal(children[0].parentSessionId, parent);
    assert.equal(children[0].isSubagent, true);
    assert.equal(children[0].displayTitle, undefined);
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

    await writeFile(fleetPath, JSON.stringify({ ...job, state: 'done', step: 3, beat: seconds + 3 }));
    const finished = () => live.find(row => row.sessionId === 'fleet:smoke-build' && row.status === 'finished');
    for (let attempt = 0; attempt < 40 && !finished(); attempt++) await setTimeout(150);
    const row = finished();
    assert.ok(row);
    await panel.dismissRow({ provider: row.provider, sessionId: row.sessionId, lastOccurredAt: row.last.occurredAt });
    for (let attempt = 0; attempt < 40 && finished(); attempt++) await setTimeout(150);
    assert.ok(!live.some(row => row.sessionId === 'fleet:smoke-build'));
    console.log('AgentDeck removed a dismissed Fleet row from the Live webview payload.');
  } finally {
    ActivityPanel.prototype.setVisible = setVisible;
    if (createdIndex) await rm(codexIndex);
    panel?.resetTitles();
  }
}

async function refreshProfiles() {
  const cards = await vscode.commands.executeCommand('agentDeck.refreshAll');
  assert.ok(Array.isArray(cards));
  return Object.fromEntries(cards.filter(card => card.accountId === 'default').map(card => {
    const { schemaVersion, accountId, accountLabel, isActive, ...snapshot } = card;
    assert.equal(schemaVersion, 1);
    return [snapshot.provider, snapshot];
  }));
}

async function verifyAccountImport(node, launcher) {
  assert.ok(process.env.CODEX_HOME && process.env.AGENTDECK_HOME, 'Use dedicated Codex and AgentDeck fixture roots');
  const auth = join(process.env.CODEX_HOME, 'auth.json');
  const credential = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture-companion-account-token' } });
  const run = promisify(execFile);
  const command = (...args) => run(node, [launcher, 'accounts', ...args], { timeout: 8000, windowsHide: true });
  await writeFile(auth, credential, { flag: 'wx' });
  try {
    const imported = await command('import', 'codex', '--label', 'Smoke account');
    const result = JSON.parse(imported.stdout);
    const listed = JSON.parse((await command('list', 'codex')).stdout);
    assert.equal(result.label, 'Smoke account');
    assert.deepEqual(listed.accounts, [result]);
    assert.equal(listed.activeAccountId, result.accountId);
    assert.doesNotMatch(JSON.stringify(listed) + imported.stderr, /fixture-companion-account-token/);
    assert.equal(await readFile(auth, 'utf8'), credential);
    console.log('AgentDeck companion imported and listed a fixture account through its stable launcher.');
    const alternate = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture-companion-alternate-token' } });
    await writeFile(auth, alternate);
    await command('import', 'codex');
    const switched = JSON.parse((await command('switch', 'codex', result.accountId)).stdout);
    assert.deepEqual(switched.account, result);
    assert.equal(switched.changed, true);
    assert.match(switched.backupId, /^\d{8}T\d{6}Z-[\da-f]{12}$/);
    assert.equal(await readFile(auth, 'utf8'), credential);
    assert.equal(await readFile(join(process.env.AGENTDECK_HOME, 'accounts', 'codex', 'backups', switched.backupId + '.json'), 'utf8'), alternate);
    console.log('AgentDeck companion switched a fixture account and kept a pre-switch backup.');
    const manualBackup = JSON.parse((await command('backup', 'codex')).stdout);
    const backups = JSON.parse((await command('backup', 'codex', '--list')).stdout);
    assert.ok(backups.some(backup => backup.backupId === manualBackup.backupId));
    const restored = JSON.parse((await command('restore', 'codex', switched.backupId)).stdout);
    assert.equal(restored.changed, true);
    assert.equal(restored.backupId, switched.backupId);
    assert.equal(await readFile(auth, 'utf8'), alternate);
    assert.equal(await readFile(join(process.env.AGENTDECK_HOME, 'accounts', 'codex', 'backups', restored.previousBackupId + '.json'), 'utf8'), credential);
    console.log('AgentDeck companion backed up and restored a fixture sign-in through its stable launcher.');
  } finally {
    await rm(auth, { force: true });
  }
}

async function verifyCopilot(extension, initial) {
  const config = vscode.workspace.getConfiguration('agentDeck.copilot');
  const target = vscode.ConfigurationTarget.Global;
  assert.equal(config.inspect('enable').globalValue, false, 'Disable Copilot in the isolated test profile before activating AgentDeck');
  assert.equal(initial, undefined);

  const { CopilotAuth } = loadedModule(extension, 'dist', 'runtime', 'quotas', 'copilot-auth.js');
  const { CopilotQuotaCollector, normalizeCopilotQuota } = loadedModule(extension, 'dist', 'runtime', 'quotas', 'copilot.js');
  const { Dashboard } = loadedModule(extension, 'dist', 'extension', 'dashboard.js');
  const { token } = CopilotAuth.prototype;
  const { read } = CopilotQuotaCollector.prototype;
  const { update } = Dashboard.prototype;
  let reading;
  let requestToken;
  CopilotAuth.prototype.token = async () => 'fixture-editor';
  CopilotQuotaCollector.prototype.read = async accessToken => {
    requestToken = accessToken;
    return { snapshot: normalizeCopilotQuota({
      quota_snapshots: { premium_interactions: { entitlement: 200, remaining: 150 } },
      quota_reset_date_utc: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    }) };
  };
  Dashboard.prototype.update = function (snapshot, ...args) {
    if (snapshot.provider === 'copilot') reading = snapshot;
    return update.call(this, snapshot, ...args);
  };
  try {
    await config.update('enable', true, target);
    const { copilot } = await refreshProfiles();
    assert.deepEqual(copilot.premium, { used: 50, limit: 200, unit: 'requests' });
    assert.deepEqual(reading, copilot);
    assert.equal(requestToken, 'fixture-editor');
    CopilotQuotaCollector.prototype.read = async () => assert.fail('A second client should use the shared Copilot snapshot');
    assert.deepEqual(await new CopilotQuotaCollector().collect(), copilot);
    console.log('AgentDeck published a fixture Copilot Premium reading through the quota dashboard.');
  } finally {
    await config.update('enable', false, target);
    CopilotAuth.prototype.token = token;
    CopilotQuotaCollector.prototype.read = read;
    Dashboard.prototype.update = update;
  }
}

async function verifyAntigravity(extension, initial) {
  assert.deepEqual(initial, { provider: 'antigravity', status: 'unavailable' });
  assert.ok(process.env.ANTIGRAVITY_HOME, 'Point Antigravity discovery at a dedicated fixture root');
  const directory = join(process.env.ANTIGRAVITY_HOME, 'daemon');
  const groups = [
    { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.6 }] },
    { displayName: 'Claude and GPT models', buckets: [{ window: 'weekly', remainingFraction: 0.2 }] },
  ];
  let email;
  const server = createServer((request, response) => {
    request.resume();
    if (request.url.endsWith('/GetUserStatus')) {
      response.end(JSON.stringify(email ? { userStatus: { email } } : {}));
    } else {
      response.end(JSON.stringify({ response: { groups, ...(email && { email }) } }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const hub = join(directory, `hub_${port}.json`);
  const transcriptDirectory = join(process.env.ANTIGRAVITY_HOME, 'brain', 'smoke-conversation', '.system_generated', 'logs');
  const transcript = join(transcriptDirectory, 'transcript.jsonl');
  const { Dashboard } = loadedModule(extension, 'dist', 'extension', 'dashboard.js');
  const { update } = Dashboard.prototype;
  let reading;
  Dashboard.prototype.update = function (snapshot, ...args) {
    if (snapshot.provider === 'antigravity') reading = snapshot;
    return update.call(this, snapshot, ...args);
  };
  try {
    await mkdir(directory, { recursive: true });
    await mkdir(transcriptDirectory, { recursive: true });
    await writeFile(transcript, [
      JSON.stringify({ type: 'USER_INPUT', content: 'Review usage for reader@example.test' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 3000, cache_read_tokens: 2000, context_window_size: 10000 }),
    ].join('\n'));
    await writeFile(hub, JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: 'smoke-token' }));
    let { antigravity } = await refreshProfiles();
    // A settings-triggered refresh can already be in progress when the fixture becomes available.
    if (!antigravity.context || !antigravity.windows?.length) ({ antigravity } = await refreshProfiles());
    assert.deepEqual(antigravity.windows.map(window => [window.pool, window.usedPercent]), [['gemini', 40], ['claude-gpt', 80]]);
    assert.equal(antigravity.context.active.usedPercent, 50);
    assert.doesNotMatch(JSON.stringify(antigravity), /reader@example/);
    assert.deepEqual(reading, antigravity);
    console.log('AgentDeck published both quota pools from a local Antigravity fixture hub.');

    email = 'first-antigravity@example.test';
    const refresh = async () => (await vscode.commands.executeCommand('agentDeck.refreshAll'))
      .filter(card => card.provider === 'antigravity');
    let cards = await refresh();
    if (!cards.some(card => card.source === 'local-hub')) cards = await refresh();
    const [first] = cards;
    assert.equal(cards.length, 1);
    assert.equal(first.source, 'local-hub');
    assert.equal(first.isActive, true);
    assert.equal(reading.context.active.usedPercent, 50);

    const { AccountManager } = loadedModule(extension, 'dist', 'extension', 'account-manager.js');
    const { createAccountVaultRegistry } = loadedModule(extension, 'dist', 'runtime', 'accounts', 'registry.js');
    const details = [];
    const errors = [];
    let chosenEmail = 'second-antigravity@example.test';
    let prompts = 0;
    const manager = new AccountManager(createAccountVaultRegistry(), refresh, message => details.push(message), {
      showInformationMessage: async (_message, options, action) => {
        if (!options?.modal) return;
        assert.equal(action, 'Check Sign-in');
        email = chosenEmail;
        prompts++;
        return action;
      },
      showErrorMessage: async message => { errors.push(message); },
      showWarningMessage: async message => { errors.push(message); },
    });
    try {
      await manager.handle({ type: 'accounts:action', action: 'signInAntigravity', provider: 'antigravity' });
      await manager.handle({ type: 'accounts:read', provider: 'antigravity', requestId: randomUUID() });
      assert.equal(details.at(-1).accounts.length, 2);
      assert.deepEqual(details.at(-1).backups, []);
      assert.equal((await refresh()).find(card => card.accountId === first.accountId)?.source, 'cached-inactive');

      const target = { provider: 'antigravity', accountId: first.accountId };
      assert.equal(await manager.switchAccount(target), undefined);
      assert.match(errors.pop(), /Sign in to that account in Antigravity/);
      chosenEmail = 'first-antigravity@example.test';
      const switched = await manager.switchAccount(target);
      assert.equal(switched.changed, true);
      assert.equal(switched.account.accountId, first.accountId);
      assert.equal(prompts, 3);
      assert.deepEqual(errors, []);
      assert.doesNotMatch(JSON.stringify(details) + JSON.stringify(await refresh()), /antigravity@example|smoke-token/);
      console.log('AgentDeck guided and verified Antigravity sign-in and switching through the Accounts drawer.');
    } finally {
      manager.dispose();
    }
  } finally {
    Dashboard.prototype.update = update;
    await rm(hub, { force: true });
    await rm(transcript, { force: true });
    await new Promise(resolve => server.close(resolve));
  }
}

async function verifyUsageGrants(initial) {
  const codex = vscode.workspace.getConfiguration('agentDeck.codex');
  const claude = vscode.workspace.getConfiguration('agentDeck.claudeCode');
  const target = vscode.ConfigurationTarget.Global;
  assert.equal(codex.get('fetchResetGrants'), false);
  assert.equal(claude.get('fetchUsageLimits'), false);
  assert.equal(initial.codex.resetGrants, undefined);
  assert.equal(initial.claude.resetGrants, undefined);
  assert.ok(process.env.CODEX_HOME && process.env.CLAUDE_CONFIG_DIR, 'Use dedicated provider fixtures');
  await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  const codexAuth = join(process.env.CODEX_HOME, 'auth.json');
  const claudeAuth = join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json');
  const originalFetch = global.fetch;
  const expiry = new Date(Date.now() + 2 * 3600_000).toISOString();
  await writeFile(codexAuth, JSON.stringify({ tokens: { access_token: 'fixture-codex-token' } }), { flag: 'wx' });
  await writeFile(claudeAuth, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-claude-token' } }), { flag: 'wx' });
  global.fetch = async (url, options) => {
    assert.equal(options.method, 'GET');
    if (url === 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits') {
      assert.equal(options.headers.Authorization, 'Bearer fixture-codex-token');
      return Response.json({ credits: [{ status: 'available', reset_type: 'codex_rate_limits', expires_at: expiry }] });
    }
    assert.equal(url, 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1');
    assert.equal(options.headers.Authorization, 'Bearer fixture-claude-token');
    return Response.json({ seven_day: { utilization: 49, resets_at: expiry },
      cedar_ember: { eligible: true, grants: [{ type: 'weekly', resets_left: 2, ends_at: expiry }] } });
  };
  try {
    await codex.update('fetchResetGrants', true, target);
    await claude.update('fetchUsageLimits', true, target);
    const { codex: codexReading, claude: claudeReading } = await refreshProfiles();
    assert.equal(codexReading.windows[0].usedPercent, 42);
    assert.deepEqual(codexReading.resetGrants, [{ kind: 'full', expiresAt: expiry, count: 1 }]);
    assert.equal(claudeReading.windows[0].usedPercent, 49);
    assert.deepEqual(claudeReading.resetGrants, [{ kind: 'weekly', expiresAt: expiry, count: 2 }]);
    console.log('AgentDeck published opt-in Codex and Claude usage reset grants from fixtures.');
  } finally {
    await codex.update('fetchResetGrants', undefined, target);
    await claude.update('fetchUsageLimits', undefined, target);
    await Promise.all([rm(codexAuth, { force: true }), rm(claudeAuth, { force: true })]);
    global.fetch = originalFetch;
  }
}

async function verifySavedQuotas(extension, companion) {
  const claude = vscode.workspace.getConfiguration('agentDeck.claudeCode');
  const target = vscode.ConfigurationTarget.Global;
  assert.equal(claude.get('fetchUsageLimits'), false);
  const { Dashboard } = loadedModule(extension, 'dist', 'extension', 'dashboard.js');
  const { updateSavedAccounts } = Dashboard.prototype;
  const fetchFixture = global.fetch;
  const run = promisify(execFile);
  const codexAuth = join(process.env.CODEX_HOME, 'auth.json');
  const claudeAuth = join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json');
  const reset = Date.now() + 2 * 3600_000;
  const fixtures = new Map();
  const trace = [];
  const accounts = [];
  let update;
  await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  Dashboard.prototype.updateSavedAccounts = function (...args) {
    updateSavedAccounts.apply(this, args);
    update = this.savedQuotas;
  };
  global.fetch = async (url, options) => {
    const fixture = fixtures.get(options?.headers?.Authorization);
    if (!fixture) {
      if (new URL(url).hostname === '127.0.0.1') return fetchFixture(url, options);
      return new Response(null, { status: 401 });
    }
    trace.push([fixture.provider, fixture.percent, url, options.method]);
    const weeklyUsed = fixture.percent === 17 ? 82 : 12;
    if (fixture.provider === 'codex') {
      return Response.json({ rate_limit: {
        primary_window: { used_percent: fixture.percent, limit_window_seconds: 18_000, reset_at: reset / 1000 },
        secondary_window: { used_percent: weeklyUsed, limit_window_seconds: 604_800, reset_at: reset / 1000 },
      } });
    }
    return Response.json({
      five_hour: { utilization: fixture.percent, resets_at: reset },
      seven_day: { utilization: weeklyUsed, resets_at: reset },
    });
  };
  try {
    for (const [provider, path] of [['codex', codexAuth], ['claude', claudeAuth]]) {
      for (const [label, percent] of [['First', 17], ['Second', 58]]) {
        const token = `fixture-editor-saved-${provider}-${label}`;
        fixtures.set(`Bearer ${token}`, { provider, percent });
        const credentials = provider === 'codex' ? { tokens: { access_token: token } } : { claudeAiOauth: { accessToken: token } };
        await writeFile(path, JSON.stringify(credentials));
        const { stdout } = await run(companion.node, [companion.launcher, 'accounts', 'import', provider, '--label', label], {
          timeout: 8000, windowsHide: true,
        });
        accounts.push({ ...JSON.parse(stdout), percent, active: label === 'Second' });
      }
    }
    const findCard = (cards, account) => cards.find(card => card.provider === account.provider && card.accountId === account.accountId);
    const cold = await vscode.commands.executeCommand('agentDeck.refreshAll');
    assert.equal(trace.filter(([provider]) => provider === 'claude').length, 0);
    for (const account of accounts.filter(account => account.provider === 'claude')) {
      assert.equal(findCard(cold, account).source, 'cached-inactive');
      assert.equal(findCard(cold, account).status, 'no-data');
    }
    await claude.update('fetchUsageLimits', true, target);
    const cards = await vscode.commands.executeCommand('agentDeck.refreshAll');
    assert.equal(update.type, 'quotas:update');
    assert.ok(Number.isFinite(Date.parse(update.updatedAt)));
    for (const account of accounts) {
      const card = findCard(cards, account);
      assert.equal(card.isActive, account.active);
      assert.equal(card.windows[0].usedPercent, account.percent);
      assert.equal(card.context, undefined);
      assert.equal(findCard(update.cards, account).windows[0].usedPercent, account.percent);
    }
    assert.deepEqual(trace.filter(([provider]) => provider === 'codex').map(request => request.slice(2)),
      Array(2).fill(['https://chatgpt.com/backend-api/wham/usage', 'GET']));
    assert.deepEqual(trace.filter(([provider]) => provider === 'claude').map(request => request.slice(2)),
      Array(2).fill(['https://api.anthropic.com/api/oauth/usage?cedar_ember=1', 'GET']));
    assert.doesNotMatch(JSON.stringify(update), /fixture-editor-saved/);
    const { readQuotaResets } = loadedModule(extension, 'dist', 'runtime', 'quota-resets.js');
    const deadlines = await readQuotaResets();
    for (const account of accounts) {
      const deadline = deadlines.find(row => row.provider === account.provider && row.accountId === account.accountId && row.window === 'five-hour');
      assert.equal(deadline?.accountLabel, account.label);
      assert.equal(!!deadline?.mirrorsProfile, account.active);
    }
    console.log('AgentDeck scheduled resets for active and inactive saved Codex and Claude accounts.');
    const { readAlerts } = loadedModule(extension, 'dist', 'runtime', 'alerts', 'store.js');
    const warnings = (await readAlerts()).history.filter(row => row.category === 'lowQuota' && row.event.accountId);
    assert.deepEqual(warnings.map(({ event }) => [event.provider, event.accountId, event.accountLabel, event.window, event.thresholdLeft]).sort(),
      accounts.filter(account => !account.active).map(account => [account.provider, account.accountId, account.label, 'weekly', 20]).sort());
    console.log('AgentDeck recorded named weekly low-quota alerts for inactive Codex and Claude accounts.');
    await claude.update('fetchUsageLimits', false, target);
    const degraded = await vscode.commands.executeCommand('agentDeck.refreshAll');
    for (const account of accounts.filter(account => account.provider === 'claude')) {
      assert.equal(findCard(degraded, account).source, 'cached-inactive');
      assert.equal(findCard(degraded, account).windows[0].usedPercent, account.percent);
    }
    assert.equal(trace.length, 4);
    console.log('AgentDeck refreshed independent saved Codex and Claude quota cards, coalesced the active reading, and honored Claude opt-in.');

    for (const [provider, path] of [['codex', codexAuth], ['claude', claudeAuth]]) {
      const first = accounts.find(account => account.provider === provider && account.label === 'First');
      const second = accounts.find(account => account.provider === provider && account.label === 'Second');
      const previous = await readFile(path, 'utf8');
      const target = { provider, accountId: first.accountId };
      const switched = await vscode.commands.executeCommand('agentDeck.switchAccount', target);
      assert.equal(switched.changed, true);
      assert.equal(switched.account.accountId, first.accountId);
      assert.equal(switched.account.isActive, true);
      assert.doesNotMatch(JSON.stringify(switched), /fixture-editor-saved/);
      assert.match(await readFile(path, 'utf8'), new RegExp(`fixture-editor-saved-${provider}-First`));
      const backup = join(process.env.AGENTDECK_HOME, 'accounts', provider, 'backups', switched.backupId + '.json');
      assert.equal(await readFile(backup, 'utf8'), previous);
      assert.equal(findCard(update.cards, first).isActive, true);
      assert.equal(findCard(update.cards, second).isActive, false);

      const noChange = await vscode.commands.executeCommand('agentDeck.switchAccount', target);
      assert.equal(noChange.changed, false);
      assert.equal(noChange.backupId, undefined);
      const current = await readFile(path, 'utf8');
      assert.equal(await vscode.commands.executeCommand('agentDeck.switchAccount', { provider, accountId: '../invalid' }), undefined);
      assert.equal(await readFile(path, 'utf8'), current);
    }
    assert.equal(trace.filter(([provider]) => provider === 'claude').length, 2);
    console.log('AgentDeck switched saved Codex and Claude accounts through VS Code, kept backups, and refreshed the active cards.');
    await verifyAccountPanel(extension, 'codex', codexAuth);
    await verifyAccountPanel(extension, 'claude', claudeAuth);
  } finally {
    await claude.update('fetchUsageLimits', undefined, target);
    await Promise.all([rm(codexAuth, { force: true }), rm(claudeAuth, { force: true })]);
    global.fetch = fetchFixture;
    Dashboard.prototype.updateSavedAccounts = updateSavedAccounts;
  }
}

async function verifyAccountPanel(extension, provider, authPath) {
  const { AccountManager } = loadedModule(extension, 'dist', 'extension', 'account-manager.js');
  const { Dashboard } = loadedModule(extension, 'dist', 'extension', 'dashboard.js');
  const { createAccountVaultRegistry } = loadedModule(extension, 'dist', 'runtime', 'accounts', 'registry.js');
  const { CodexDesktopRestart } = loadedModule(extension, 'dist', 'runtime', 'accounts', 'codex-desktop.js');
  const restartDesktop = CodexDesktopRestart.prototype.afterSwitch;
  const desktopRequests = [];
  const dashboard = new Dashboard(extension.extensionUri, () => [], { enabled: true, maskEmails: true });
  const updates = [];
  const errors = [];
  const notices = [];
  const confirmations = [];
  let label;
  let importFile;
  let confirmation;
  let refreshes = 0;
  const vaults = createAccountVaultRegistry();
  const manager = new AccountManager(vaults, async () => {
    await vscode.commands.executeCommand('agentDeck.refreshAll');
    refreshes++;
  }, message => dashboard.publishAccountMessage(message), {
    showInputBox: async options => {
      assert.equal(options.validateInput('Drawer account'), undefined);
      assert.match(options.validateInput('x'.repeat(81)), /80 characters/);
      return label;
    },
    withProgress: async (options, task) => {
      assert.equal(options.location, vscode.ProgressLocation.Notification);
      assert.equal(options.cancellable, true);
      const cancellation = new vscode.CancellationTokenSource();
      try {
        return await task({ report() {} }, cancellation.token);
      } finally {
        cancellation.dispose();
      }
    },
    showOpenDialog: async options => {
      assert.equal(options.canSelectMany, false);
      assert.deepEqual(options.filters, { JSON: ['json'] });
      return importFile && [importFile];
    },
    showWarningMessage: async (message, options) => {
      confirmations.push(message);
      assert.equal(options.modal, true);
      return confirmation;
    },
    showInformationMessage: async message => { notices.push(message); },
    showErrorMessage: async message => { errors.push(message); },
  });
  let receive;
  let disposeView;
  let pending;
  const disposable = { dispose() {} };
  const view = {
    webview: {
      onDidReceiveMessage: listener => { receive = listener; return disposable; },
      asWebviewUri: uri => uri,
      postMessage: message => { updates.push(message); return Promise.resolve(true); },
    },
    onDidChangeVisibility: () => disposable,
    onDidDispose: listener => { disposeView = listener; return disposable; },
    visible: false,
  };
  const actions = dashboard.onAccountAction(request => { pending = manager.handle(request); });
  dashboard.resolveWebviewView(view);
  assert.match(view.webview.html, /<script type="module" src="[^"]*\/modules\/webview\/dashboard\.js">/);
  assert.match(view.webview.html, /id="import-legacy"/);
  assert.match(view.webview.html, /id="sign-in-codex"/);
  assert.match(view.webview.html, /name="codexDesktopRestart"/);
  assert.match(view.webview.html, /name="codexBackgroundTokenRefresh"/);
  const cached = { provider: 'codex', status: 'no-data' };
  dashboard.update(cached);
  receive('ready');
  receive({ type: 'accounts:read', provider, requestId: randomUUID() });
  assert.equal(pending, undefined);
  assert.deepEqual(updates, []);
  receive({ type: 'ready' });
  assert.deepEqual(updates[0], { type: 'quotas:profile', snapshot: { ...cached, pace: {} } });
  const send = async request => {
    receive({ provider, ...request });
    await pending;
  };
  const action = (action, options) => send({ type: 'accounts:action', action, ...options });
  const read = async () => {
    const requestId = randomUUID();
    await send({ type: 'accounts:read', requestId });
    const reading = updates.findLast(message => message.type === 'accounts:details' && message.requestId === requestId);
    assert.equal(reading?.status, 'available');
    return reading;
  };
  try {
    if (provider === 'codex') CodexDesktopRestart.prototype.afterSwitch = async (mode, confirm, stillCurrent) => {
      if (await stillCurrent()) desktopRequests.push({ mode, canPrompt: !!confirm });
    };
    const original = await readFile(authPath, 'utf8');
    const initial = await read();
    await send({ type: 'accounts:read', requestId: 'invalid' });
    assert.deepEqual(updates.at(-1), { type: 'accounts:readRejected' });
    const vault = vaults.find(provider);
    const list = vault.list;
    const requestId = randomUUID();
    const beforeFailure = updates.length;
    try {
      vault.list = async () => { throw Object.assign(new Error('private-fixture-path'), { code: 'EACCES' }); };
      await send({ type: 'accounts:read', requestId });
    } finally {
      vault.list = list;
    }
    assert.deepEqual(updates.slice(beforeFailure), [{
      type: 'accounts:details', status: 'unavailable', provider, requestId,
      message: 'Could not read saved accounts. Use Refresh All to try again.', code: 'EACCES',
    }]);
    assert.deepEqual((await read()).accounts, initial.accounts);
    await action('restore', { backupId: '../invalid' });
    assert.deepEqual(updates.at(-1), { type: 'accounts:busy', busy: false });
    assert.deepEqual(updates.at(-2), { type: 'ui:feedback', scope: 'accounts', level: 'error', message: 'Invalid account request.' });
    await action('backup');
    const backedUp = await read();
    const backup = backedUp.backups.find(candidate => !initial.backups.some(row => row.backupId === candidate.backupId));
    assert.ok(backup);
    assert.equal(await readFile(authPath, 'utf8'), original);

    const token = 'fixture-drawer-only-credential';
    const other = JSON.stringify(provider === 'codex' ? { tokens: { access_token: token } } : { claudeAiOauth: { accessToken: token } });
    await writeFile(authPath, other);
    await action('importCurrent');
    assert.equal((await read()).accounts.length, initial.accounts.length);
    label = 'Drawer account';
    await action('importCurrent');
    const imported = (await read()).accounts.find(account => account.label === label);
    assert.equal(imported?.isActive, true);

    await action('restore', { backupId: backup.backupId });
    assert.equal(await readFile(authPath, 'utf8'), other);
    confirmation = 'Restore';
    await action('restore', { backupId: backup.backupId });
    assert.equal(await readFile(authPath, 'utf8'), original);
    const restored = await read();
    assert.equal(restored.accounts.find(account => account.isActive)?.accountId, initial.accounts.find(account => account.isActive)?.accountId);
    assert.ok(restored.backups.some(row => row.backupId === backup.backupId));
    const recovery = restored.backups.find(row => !backedUp.backups.some(candidate => candidate.backupId === row.backupId));
    assert.ok(recovery);
    const recoveryPath = join(process.env.AGENTDECK_HOME, 'accounts', provider, 'backups', recovery.backupId + '.json');
    assert.equal(await readFile(recoveryPath, 'utf8'), other);
    assert.equal(refreshes, 2);
    assert.equal(confirmations.length, 2);
    assert.ok(confirmations.every(message => message.includes(backup.backupId.slice(-6))));
    assert.equal(updates.findLast(message => message.type === 'accounts:busy').busy, false);
    assert.deepEqual(errors, []);
    assert.doesNotMatch(JSON.stringify(updates), /fixture-drawer-only-credential|fixture-editor-saved/);
    if (provider === 'codex') assert.deepEqual(desktopRequests, [{ mode: 'manual', canPrompt: true }]);
    console.log(`AgentDeck Accounts drawer imported, backed up, and restored a ${provider} sign-in through its webview handler.`);

    const second = initial.accounts.find(account => account.label === 'Second');
    const first = initial.accounts.find(account => account.label === 'First');
    const settings = { enabled: true, weeklyRemainingThreshold: 5, fiveHourRemainingThreshold: 60, lockDurationMinutes: 30,
      ...(provider === 'codex' && { codexDesktopRestart: 'auto', codexBackgroundTokenRefresh: true }),
    };
    const policy = settings => send({ type: 'accounts:patchPolicy', settings });
    const activeId = cards => cards.find(card => card.provider === provider && card.isActive)?.accountId;
    if (provider === 'claude') {
      await policy(settings);
      assert.match(errors.pop(), /Enable Claude Code usage-limit reads/);
      assert.equal((await read()).policy.enabled, false);
      await vscode.workspace.getConfiguration('agentDeck.claudeCode').update('fetchUsageLimits', true, vscode.ConfigurationTarget.Global);
    }
    const manual = await vscode.commands.executeCommand('agentDeck.switchAccount', { provider, accountId: second.accountId });
    assert.equal(manual.changed, true);
    await action('lock');
    await policy(settings);
    const locked = await read();
    assert.equal(locked.policy.enabled, true);
    assert.equal(locked.policy.codexDesktopRestart, settings.codexDesktopRestart);
    assert.equal(locked.policy.codexBackgroundTokenRefresh, settings.codexBackgroundTokenRefresh);
    assert.ok(Date.parse(locked.lockUntil) > Date.now());
    assert.equal(activeId(await vscode.commands.executeCommand('agentDeck.refreshAll')), second.accountId);
    const { readAlerts } = loadedModule(extension, 'dist', 'runtime', 'alerts', 'store.js');
    const switchHistory = async () => (await readAlerts()).history.filter(row => row.category === 'autoSwitch' && row.event.provider === provider);
    assert.deepEqual(await switchHistory(), []);

    await action('unlock');
    assert.equal(activeId(await vscode.commands.executeCommand('agentDeck.refreshAll')), first.accountId);
    const autoSwitched = await read();
    assert.equal(autoSwitched.accounts.find(account => account.isActive)?.accountId, first.accountId);
    assert.ok(Date.parse(autoSwitched.lockUntil) > Date.now());
    assert.equal(await readFile(authPath, 'utf8'), original);
    const records = await switchHistory();
    assert.equal(records.length, 1);
    assert.equal(records[0].delivery, 'disabled');
    assert.equal(records[0].event.fromAccountLabel, second.label);
    assert.equal(records[0].event.toAccountLabel, first.label);
    assert.doesNotMatch(JSON.stringify(records), /fixture-editor-saved|fixture-drawer-only-credential/);
    assert.deepEqual(errors, []);
    console.log(`AgentDeck applied the ${provider} auto-switch policy during VS Code quota refresh and respected the lock.`);
    console.log(`AgentDeck recorded the ${provider} automatic switch in shared Alerts history.`);
    if (provider === 'codex') {
      for (let attempt = 0; attempt < 20 && !desktopRequests.some(request => request.mode === 'auto'); attempt++) await setTimeout(50);
      assert.deepEqual(desktopRequests.at(-1), { mode: 'auto', canPrompt: true });
      console.log('AgentDeck applied the Codex desktop restart mode after a committed automatic account switch.');
      const source = join(process.env.AGENTDECK_HOME, 'Shared Codex Accounts.json');
      const token = 'fixture-legacy-access-token';
      const claims = Buffer.from(JSON.stringify({ sub: 'legacy-fixture-user' })).toString('base64url');
      const contents = JSON.stringify([{ account_name: 'Legacy backup reader@example.test', tokens: {
        access_token: token, id_token: `fixture.${claims}.signature`,
      } }]);
      await writeFile(source, contents);
      await action('importLegacy', { path: source });
      assert.equal((await read()).accounts.length, autoSwitched.accounts.length);
      importFile = vscode.Uri.file(source);
      await action('importLegacy');
      const account = (await read()).accounts.find(row => row.label === 'Legacy backup [email]');
      assert.equal(account?.isActive, false);
      assert.equal(await readFile(source, 'utf8'), contents);
      assert.equal(await readFile(authPath, 'utf8'), original);
      assert.match(notices.at(-1), /Imported 1 Codex account/);
      await action('importLegacy');
      assert.match(notices.at(-1), /Skipped 1 already saved/);
      assert.deepEqual(errors, []);
      assert.doesNotMatch(JSON.stringify(updates) + JSON.stringify(notices), /fixture-legacy-access-token|legacy-fixture-user|reader@example/);
      console.log('AgentDeck imported a selected Codex Shared JSON through the Accounts drawer without switching sign-ins.');
      const { CodexBrowserLogin } = loadedModule(extension, 'dist', 'runtime', 'sources', 'codex-login.js');
      const runBrowser = CodexBrowserLogin.prototype.run;
      const browserAccess = 'fixture-browser-smoke-access-token';
      const browserUser = Buffer.from(JSON.stringify({ sub: 'browser-smoke-user' })).toString('base64url');
      let loginRuns = 0;
      CodexBrowserLogin.prototype.run = async (profile, signal) => {
        assert.equal(signal.aborted, false);
        assert.notEqual(profile, process.env.CODEX_HOME);
        loginRuns++;
        await writeFile(join(profile, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: {
          access_token: browserAccess, id_token: `fixture.${browserUser}.signature`,
        } }), { mode: 0o600 });
        return true;
      };
      try {
        label = undefined;
        await action('signIn');
        assert.equal(loginRuns, 0);
        label = 'Browser sign-in';
        const beforeRefresh = refreshes;
        await action('signIn');
        assert.equal(loginRuns, 1);
        assert.equal(refreshes, beforeRefresh + 1);
        const saved = (await read()).accounts.find(row => row.label === label);
        assert.equal(saved?.isActive, false);
        assert.equal(await readFile(authPath, 'utf8'), original);
        assert.match(notices.at(-1), /Saved Codex account/);
        assert.doesNotMatch(JSON.stringify(updates) + JSON.stringify(notices), /fixture-browser-smoke-access-token|browser-smoke-user/);
        assert.deepEqual(errors, []);
      } finally {
        CodexBrowserLogin.prototype.run = runBrowser;
      }
      console.log('AgentDeck saved a Codex browser sign-in through the Accounts drawer without activating it.');
    }
  } finally {
    CodexDesktopRestart.prototype.afterSwitch = restartDesktop;
    manager.dispose();
    actions.dispose();
    disposeView();
    dashboard.dispose();
  }
}

function loadedModule(extension, ...parts) {
  const cachePath = join(extension.extensionPath, ...parts).toLowerCase();
  const loaded = Object.values(require.cache).find(entry => entry.filename.toLowerCase() === cachePath);
  assert.ok(loaded, `Find the module instance loaded by the extension host: ${parts.join('/')}`);
  return loaded.exports;
}
