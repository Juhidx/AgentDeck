const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { promisify } = require('node:util');
const vscode = require('vscode');
const { eventually } = require('../helpers/fixture.cjs');
const { moduleAt } = require('./support.cjs');
const { verifyAccountPanel } = require('./account-drawer.cjs');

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

async function verifySavedQuotas(extension, companion, api, messages) {
  const claude = vscode.workspace.getConfiguration('agentDeck.claudeCode');
  const target = vscode.ConfigurationTarget.Global;
  assert.equal(claude.get('fetchUsageLimits'), false);
  const fetchFixture = global.fetch;
  const run = promisify(execFile);
  const codexAuth = join(process.env.CODEX_HOME, 'auth.json');
  const claudeAuth = join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json');
  const reset = Date.now() + 2 * 3600_000;
  const fixtures = new Map();
  const trace = [];
  const accounts = [];
  const latestSavedQuotas = () => messages.findLast(message => message.type === 'quotas:update');
  let claudeResponse;
  await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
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
    await claudeResponse;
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
    const beforeOptIn = messages.length;
    const previousCards = latestSavedQuotas().cards;
    const codexAccounts = accounts.filter(account => account.provider === 'codex');
    const previousClaudeCards = previousCards.filter(card => card.provider === 'claude');
    let releaseClaude;
    claudeResponse = new Promise(resolve => { releaseClaude = resolve; });
    await claude.update('fetchUsageLimits', true, target);
    const refresh = vscode.commands.executeCommand('agentDeck.refreshAll');
    let cards;
    try {
      await eventually(() => trace.some(([provider]) => provider === 'claude'));
      const interim = await eventually(() => messages.slice(beforeOptIn).find(message => message.type === 'quotas:update' &&
        !message.updatedAt && codexAccounts.every(account => {
          const card = findCard(message.cards, account);
          return card?.windows[0]?.usedPercent === account.percent && card !== findCard(previousCards, account);
        })), { message: 'Codex cards did not update while the Claude quota response was held.' });
      assert.deepEqual(interim.cards.filter(card => card.provider === 'claude'), previousClaudeCards);
      assert.ok(!messages.slice(beforeOptIn).some(message => message.type === 'quotas:update' && message.updatedAt));
    } finally {
      releaseClaude();
      cards = await refresh;
    }
    const update = latestSavedQuotas();
    assert.equal(update?.type, 'quotas:update');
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
    const { readQuotaResets } = moduleAt(extension, 'runtime', 'quota-resets.js');
    const deadlines = await readQuotaResets();
    for (const account of accounts) {
      const deadline = deadlines.find(row => row.provider === account.provider && row.accountId === account.accountId && row.window === 'five-hour');
      assert.equal(deadline?.accountLabel, account.label);
      assert.equal(!!deadline?.mirrorsProfile, account.active);
    }
    console.log('AgentDeck scheduled resets for active and inactive saved Codex and Claude accounts.');
    const { readAlerts } = moduleAt(extension, 'runtime', 'alerts', 'store.js');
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

    const config = vscode.workspace.getConfiguration('agentDeck');
    try {
      await config.update('codex.enable', false, target);
      await config.update('claudeCode.enable', false, target);
      const disabledCards = await vscode.commands.executeCommand('agentDeck.refreshAll');
      assert.ok(!disabledCards.some(card => card.provider === 'codex' || card.provider === 'claude'));
      assert.deepEqual(await vscode.commands.executeCommand('agentDeck.refresh'), { provider: 'codex', status: 'unavailable', disabled: true });
      assert.ok(!latestSavedQuotas().cards.some(card => card.provider === 'codex' || card.provider === 'claude'));
      const report = await vscode.commands.executeCommand('agentDeck.showDiagnostics');
      for (const provider of ['codex', 'claude']) assert.equal(report.providers.find(row => row.provider === provider).quota, 'disabled');
      assert.equal(trace.length, 4);
    } finally {
      await config.update('codex.enable', undefined, target);
      await config.update('claudeCode.enable', undefined, target);
    }
    const resumed = await vscode.commands.executeCommand('agentDeck.refreshAll');
    for (const account of accounts) assert.equal(findCard(resumed, account)?.windows[0]?.usedPercent, account.percent);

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
      assert.equal(findCard(latestSavedQuotas().cards, first).isActive, true);
      assert.equal(findCard(latestSavedQuotas().cards, second).isActive, false);

      const noChange = await vscode.commands.executeCommand('agentDeck.switchAccount', target);
      assert.equal(noChange.changed, false);
      assert.equal(noChange.backupId, undefined);
      const current = await readFile(path, 'utf8');
      assert.equal(await vscode.commands.executeCommand('agentDeck.switchAccount', { provider, accountId: '../invalid' }), undefined);
      assert.equal(await readFile(path, 'utf8'), current);
    }
    assert.equal(trace.filter(([provider]) => provider === 'claude').length, 2);
    console.log('AgentDeck switched saved Codex and Claude accounts through VS Code, kept backups, and refreshed the active cards.');
    const saved = accounts.find(account => account.provider === 'codex' && account.label === 'Second');
    const before = latestSavedQuotas();
    for (const [scope, profileUpdates] of [[{ provider: 'codex', accountId: saved.accountId }, []],
      [{ provider: 'codex' }, ['codex']]]) {
      const start = messages.length;
      api.sendRequest({ type: 'quotas:refresh', ...scope });
      const response = await eventually(() => messages.slice(start).find(message => message.type === 'quotas:refreshResult'));
      assert.deepEqual(response, { type: 'quotas:refreshResult', target: scope });
      const published = messages.slice(start);
      assert.deepEqual(published.filter(message => message.type === 'quotas:profile')
        .map(message => message.snapshot.provider), profileUpdates);
      const updated = published.find(message => message.type === 'quotas:update');
      assert.equal(updated.targeted, true);
      assert.equal(updated.updatedAt, before.updatedAt);
      assert.deepEqual(updated.cards.filter(card => card.provider === 'claude'),
        before.cards.filter(card => card.provider === 'claude'));
      assert.equal(findCard(updated.cards, saved).isActive, false);
    }
    await verifyAccountPanel(extension, 'codex', codexAuth);
    await verifyAccountPanel(extension, 'claude', claudeAuth);
  } finally {
    await claude.update('fetchUsageLimits', undefined, target);
    await Promise.all([rm(codexAuth, { force: true }), rm(claudeAuth, { force: true })]);
    global.fetch = fetchFixture;
  }
}

module.exports = { verifyAccountImport, verifySavedQuotas };
