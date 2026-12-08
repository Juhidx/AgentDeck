const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const vscode = require('vscode');
const { eventually } = require('../helpers/fixture.cjs');
const { moduleAt } = require('./support.cjs');

async function verifyAccountPanel(extension, provider, authPath) {
  const { AccountManager } = moduleAt(extension, 'extension', 'account-manager.js');
  const { Dashboard } = moduleAt(extension, 'extension', 'dashboard.js');
  const { createAccountVaultRegistry } = moduleAt(extension, 'runtime', 'accounts', 'registry.js');
  const desktopRequests = [];
  const dashboard = new Dashboard(extension.extensionUri, () => [], {
    chatTitles: { enabled: true, maskEmails: true },
  });
  const updates = [];
  const errors = [];
  const notices = [];
  const confirmations = [];
  let label;
  let importFile;
  let confirmation;
  let refreshes = 0;
  const vaults = createAccountVaultRegistry();
  const browserAccess = 'fixture-browser-smoke-access-token';
  const browserUser = Buffer.from(JSON.stringify({ sub: 'browser-smoke-user' })).toString('base64url');
  let loginRuns = 0;
  const browserLogin = { async run(profile, signal) {
    assert.equal(signal.aborted, false);
    assert.notEqual(profile, process.env.CODEX_HOME);
    loginRuns++;
    await writeFile(join(profile, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: {
      access_token: browserAccess, id_token: 'fixture.' + browserUser + '.signature',
    } }), { mode: 0o600 });
    return true;
  } };
  const desktopRestart = { async afterSwitch(mode, confirm, stillCurrent) {
    if (await stillCurrent()) desktopRequests.push({ mode, canPrompt: !!confirm });
  } };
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
  }, undefined, desktopRestart, browserLogin);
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
  assert.deepEqual(updates.find(message => message.type === 'quotas:profile'),
    { type: 'quotas:profile', snapshot: { ...cached, pace: {} } });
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
    const original = await readFile(authPath, 'utf8');
    const initial = await read();
    await send({ type: 'accounts:read', requestId: 'invalid' });
    assert.deepEqual(updates.at(-1), { type: 'accounts:readRejected' });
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
    const { readAlerts } = moduleAt(extension, 'runtime', 'alerts', 'store.js');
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
      manager.afterAccountChange('codex');
      await eventually(() => desktopRequests.some(request => request.mode === 'auto'));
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
      console.log('AgentDeck saved a Codex browser sign-in through the Accounts drawer without activating it.');
    }
  } finally {
    manager.dispose();
    actions.dispose();
    disposeView();
    dashboard.dispose();
  }
}

module.exports = { verifyAccountPanel };
