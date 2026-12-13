const assert = require('node:assert/strict');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { projectQuotaPace } = require('../dist/extension/quota-presentation');
const { AccountVaultRegistry } = require('../dist/runtime/accounts/registry');
const { updateAlertSettings } = require('../dist/runtime/alerts/store');
const { storeEvent } = require('../dist/runtime/event-store');
const { hasFocusedEditor } = require('../dist/runtime/focus');
const { defaultHookRegistry } = require('../dist/runtime/hooks/registry');
const { launcherPath } = require('../dist/runtime/install');
const { eventually, fixtureEnvironment, tempDirectory, withEnvOverrides } = require('./helpers/fixture.cjs');
const { EventEmitter, loadExtensionModule, webviewFixture } = require('./helpers/vscode.cjs');

test('diagnostics report known extension conflicts and registrations without exposing config data', async t => {
  const root = await tempDirectory(t, 'AgentDeck diagnostics ');
  const env = fixtureEnvironment(root);
  const keys = ['AGENTDECK_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ANTIGRAVITY_CONFIG_DIR', 'CURSOR_HOME', 'KIMI_CODE_HOME',
    'COPILOT_HOME', 'USERPROFILE', 'HOME'];
  withEnvOverrides(t, Object.fromEntries(keys.map(key => [key, env[key]])));
  await Promise.all([mkdir(env.CLAUDE_CONFIG_DIR), mkdir(env.CODEX_HOME)]);
  const claudeConfig = join(env.CLAUDE_CONFIG_DIR, '.claude.json');
  const mcp = JSON.stringify({ mcpServers: {
    codex: { command: 'node', args: [join(env.AGENTDECK_HOME, 'launcher.cjs'), 'mcp', 'codex'] },
    agy: { type: 'http', url: 'https://owner@example.test/private-service' },
    'private-server': { command: 'secret-command' },
  } });
  await writeFile(claudeConfig, mcp);
  await writeFile(join(env.CODEX_HOME, 'config.toml'), 'private [invalid]');
  const catalog = {
    getExtension: id => id === 'local.snitch' ? { isActive: true } : undefined,
    all: [
      { isActive: true, packageJSON: { name: 'Claude-Code-Usage', publisher: 'GrowthJack' } },
      { isActive: false, packageJSON: { name: 'codex-accounts-manager', publisher: 'undefined_publisher' } },
      { isActive: true, packageJSON: { name: 'notifier', publisher: 'unrelated' } },
    ],
  };
  const { collectDiagnostics, collectHookCardStatuses } = loadExtensionModule(t, 'diagnostics', { extensions: catalog });
  const report = await collectDiagnostics({ list: () => [] },
    { antigravityEnabled: true, copilotEnabled: false, claudeUsageEnabled: false, fileQuotaEnabled: () => true }, undefined, '0.1.0', true);
  assert.equal(report.codex.accountsManager, 'enabled');
  assert.equal(report.companion.state, 'not-installed');
  assert.equal(report.quotaNexusImported, true);
  assert.equal(report.extensions.find(extension => extension.id === 'kamalpulaparthi.notifier').state, 'inactive');
  assert.ok(report.warnings.some(warning => warning.includes('Claude logs') && warning.includes('write back')));
  const providers = new Map(report.providers.map(provider => [provider.provider, provider]));
  assert.deepEqual(providers.get('claude').mcp, { state: 'registered', owned: 1, legacy: 0, conflicts: 1 });
  assert.equal(providers.get('codex').mcp.state, 'unreadable');
  assert.equal(providers.get('copilot').quota, 'disabled');
  assert.equal(providers.get('cursor').quota, 'unsupported');
  assert.doesNotMatch(JSON.stringify(report), /launcher\.cjs|owner@|secret-command|private-server|config\.toml/);
  assert.equal(await readFile(claudeConfig, 'utf8'), mcp);

  await Promise.all(['cursor', 'kimi'].map(async provider => {
    const adapter = defaultHookRegistry.get(provider);
    const config = adapter.configPath();
    const { content } = adapter.planConfig({ snapshot: { content: null, mode: 0o600 }, mode: 'plan', replaceLegacy: false,
      node: join(root, 'different-node', process.platform === 'win32' ? 'node.exe' : 'node'), launcher: launcherPath() });
    await mkdir(env[provider === 'cursor' ? 'CURSOR_HOME' : 'KIMI_CODE_HOME'], { recursive: true });
    await writeFile(config, content);
  }));
  const unavailable = { cursor: 'runtime-unavailable', kimi: 'runtime-unavailable' };
  assert.deepEqual(await collectHookCardStatuses(), unavailable);
  const runtime = join(env.AGENTDECK_HOME, 'runtime');
  await mkdir(runtime, { recursive: true });
  const pointer = join(runtime, 'current.json');
  await writeFile(pointer, '{invalid');
  assert.deepEqual(await collectHookCardStatuses(), unavailable);
  assert.equal(await readFile(pointer, 'utf8'), '{invalid');
});

test('Relay logs open a bounded read-only preview and release its contents', async t => {
  const workspace = await tempDirectory(t, 'AgentDeck log controller ');
  const target = { workspace, jobId: 'b'.repeat(16), provider: 'codex', startedAt: new Date().toISOString() };
  const directory = join(workspace, '.worker-state', 'durable-jobs', 'runs', target.jobId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'meta.json'), JSON.stringify({
    owner: 'agentdeck-relay-v1', id: target.jobId, agent: target.provider, created_at: Date.parse(target.startedAt),
  }));
  const showTextDocument = t.mock.fn(async () => {});
  const dispose = t.mock.fn();
  let provider;
  let lastUri;
  let openError;
  const { RelayLogs } = loadExtensionModule(t, 'relay-logs', {
    Uri: { from: ({ scheme, path, query }) => `${scheme}:${path}?${query}` },
    workspace: {
      registerTextDocumentContentProvider(scheme, contentProvider) {
        assert.equal(scheme, 'agentdeck-relay-logs');
        provider = contentProvider;
        return { dispose };
      },
      async openTextDocument(uri) {
        lastUri = uri;
        if (openError) throw openError;
        return { uri, text: provider.provideTextDocumentContent(uri) };
      },
    },
    window: { showTextDocument },
  });
  const logs = new RelayLogs();
  const resolveTarget = async () => target;
  assert.equal(await logs.open(resolveTarget), 'empty');

  const token = 'sk-fixture_log_secret_123456789';
  await writeFile(join(directory, 'stdout.log'), `${'x'.repeat(20_000)}\nWorker token ${token}\n`);
  let resolutions = 0;
  assert.equal(await logs.open(async () => ++resolutions === 1 ? target : undefined), 'unavailable');
  assert.equal(showTextDocument.mock.callCount(), 0);

  const opening = logs.open(resolveTarget);
  assert.equal(await logs.open(resolveTarget), 'unavailable');
  assert.equal(await opening, 'opened');
  const [{ text, uri }, options] = showTextDocument.mock.calls[0].arguments;
  assert.deepEqual(options, { preview: true });
  assert.match(uri, /^agentdeck-relay-logs:/);
  assert.match(text, /\[Earlier output omitted\]\nWorker token \[redacted\]/);
  assert.ok(!text.includes(token));
  assert.equal(provider.provideTextDocumentContent(uri), undefined);

  openError = new Error('Fixture editor failure');
  assert.equal(await logs.open(resolveTarget), 'failed');
  assert.equal(provider.provideTextDocumentContent(lastUri), undefined);
  logs.dispose();
  assert.equal(dispose.mock.callCount(), 1);
  assert.equal(await logs.open(resolveTarget), 'unavailable');
});

test('Relay review opens read-only snapshots and rechecks the target after file selection', async t => {
  const target = { stageId: 'a'.repeat(16), jobId: 'b'.repeat(16), workspace: '/private/workspace' };
  let provider;
  const opened = new Map();
  const diffs = [];
  const { RelayReview } = loadExtensionModule(t, 'relay-review', {
    Uri: { from: ({ scheme, path, query }) => `${scheme}:${path}?${query}` },
    workspace: {
      registerTextDocumentContentProvider(scheme, contentProvider) {
        assert.equal(scheme, 'agentdeck-relay-review');
        provider = contentProvider;
        return { dispose() {} };
      },
      async openTextDocument(uri) { opened.set(uri, provider.provideTextDocumentContent(uri)); },
    },
    window: {
      async showQuickPick(paths) {
        assert.deepEqual(paths, ['src/example.ts']);
        return paths[0];
      },
    },
    commands: { async executeCommand(...args) { diffs.push(args); } },
  });
  let reads = 0;
  const review = new RelayReview({
    async inspect() { return { status: 'drift_blocked', updated: ['src/example.ts'], missing: [], drifted: ['src/example.ts'] }; },
    async reviewFile(workspace, stageId, jobId, path) {
      assert.deepEqual({ workspace, stageId, jobId }, target);
      assert.equal(path, 'src/example.ts');
      reads++;
      return { status: 'available', before: 'old', after: 'new', beforeMode: 0o644, afterMode: 0o644, originalDrifted: true };
    },
  });
  t.after(() => review.dispose());
  let resolutions = 0;
  assert.equal(await review.open(async () => ++resolutions === 1 ? target : undefined), 'unavailable');
  assert.equal(reads, 0);
  assert.equal(await review.open(async () => target), 'opened');
  const [[command, before, after, title]] = diffs;
  assert.equal(command, 'vscode.diff');
  assert.deepEqual([opened.get(before), opened.get(after)], ['old', 'new']);
  assert.match(title, /against current original/);
  assert.equal(provider.provideTextDocumentContent(after), undefined);
});

test('Relay apply confirms exact deletions and passes the preview revision after rechecking the target', async t => {
  const target = { stageId: 'a'.repeat(16), jobId: 'b'.repeat(16), workspace: '/private/workspace' };
  const revision = 'c'.repeat(64);
  let answer;
  const dialogs = [];
  const writes = [];
  const { RelayReview } = loadExtensionModule(t, 'relay-review', {
    window: { async showWarningMessage(...args) { dialogs.push(args); return answer; } },
  });
  const review = new RelayReview({
    async inspect() { return { status: 'verified_stopped', updated: ['new.txt'], missing: ['old.txt'], review_revision: revision }; },
    async apply(...args) { writes.push(args); return { status: 'blocked', reason: 'review_changed' }; },
  });
  t.after(() => review.dispose());
  assert.equal(await review.apply(async () => target), 'dismissed');
  assert.equal(dialogs[0][1].modal, true);
  assert.equal(dialogs[0][1].detail, '/private/workspace\n\nWrite new.txt\nDelete old.txt');
  assert.deepEqual(writes, []);
  answer = 'Apply Changes';
  let resolutions = 0;
  assert.equal(await review.apply(async () => ++resolutions === 1 ? target : undefined), 'unavailable');
  assert.deepEqual(writes, []);
  assert.equal(await review.apply(async () => target), 'review_changed');
  assert.deepEqual(writes, [[target.workspace, target.stageId, ['old.txt'], { jobId: target.jobId, reviewRevision: revision }]]);
});

test('Relay abandon confirms the bound stage and preserves it when selection becomes stale', async t => {
  const target = { stageId: 'a'.repeat(16), jobId: 'b'.repeat(16), workspace: '/private/workspace' };
  let answer;
  const calls = [];
  const { RelayReview } = loadExtensionModule(t, 'relay-review', {
    window: { async showWarningMessage(...args) { calls.push(['confirm', ...args]); return answer; } },
  });
  const review = new RelayReview({
    async planAbandon() { return { status: 'ready' }; },
    async abandon(...args) { calls.push(['abandon', ...args]); return { status: 'abandoned', cleanup_pending: true }; },
  });
  t.after(() => review.dispose());
  assert.equal(await review.abandon(async () => target), 'dismissed');
  assert.equal(calls[0][2].modal, true);
  assert.match(calls[0][2].detail, new RegExp(target.stageId));
  answer = 'Abandon Stage';
  let resolutions = 0;
  assert.equal(await review.abandon(async () => ++resolutions === 1 ? target : undefined), 'unavailable');
  assert.equal(calls.length, 2);
  assert.equal(await review.abandon(async () => target), 'cleanup_pending');
  assert.deepEqual(calls.at(-1), ['abandon', target.workspace, target.stageId, target.jobId]);
});

test('one workspace listener classifies settings changes and preserves the legacy email preference', async t => {
  const changes = new EventEmitter();
  const values = new Map([
    ['agentDeck.refresh.activeIntervalMs', 10],
    ['agentDeck.live.maskChatTitleEmails', false],
    ['agentDeck.antigravity.dataDirectory', '  test data  '],
    ['agentDeck.claudeCode.fetchUsageLimits', true],
  ]);
  const workspace = {
    getConfiguration: section => ({
      get: (name, fallback) => values.get(`${section}.${name}`) ?? fallback,
      inspect: name => ({ globalValue: values.get(`${section}.${name}`) }),
      async update(name, value, target) {
        assert.equal(target, 1);
        values.set(`${section}.${name}`, value);
      },
    }),
    onDidChangeConfiguration: changes.event,
  };
  const { ExtensionSettingsService } = loadExtensionModule(t, 'settings', { workspace, ConfigurationTarget: { Global: 1 } });
  const settings = new ExtensionSettingsService();
  const received = [];
  settings.onChange(change => received.push(change));
  settings.onChange(() => undefined);
  assert.equal(changes.listeners.size, 1);
  assert.deepEqual(settings.refresh, { activeIntervalMs: 30_000, pauseWhenUnfocused: true });
  assert.deepEqual(settings.chatTitles, { enabled: true, maskEmails: false });
  assert.deepEqual(await settings.toggleMaskEmails(), { enabled: true, maskEmails: true });
  assert.equal(values.get('agentDeck.privacy.maskEmails'), true);
  assert.equal(values.get('agentDeck.live.maskChatTitleEmails'), false);
  assert.equal(settings.antigravityDataDirectory, 'test data');
  assert.equal(settings.claudeUsageEnabled, true);
  assert.equal(settings.codexResetGrantsEnabled, false);

  changes.fire({ affectsConfiguration: section => section === 'editor' });
  assert.equal(received.length, 0);
  const sections = new Set(['agentDeck.refresh', 'agentDeck.claudeCode.fetchUsageLimits', 'agentDeck.live', 'agentDeck.statusBar']);
  changes.fire({ affectsConfiguration: section => sections.has(section) });
  assert.deepEqual(received, [{
    refreshSchedule: true, quotas: true, claudeUsage: true, chatTitles: true, antigravityData: false, quotaDisplay: true,
    analytics: false, analyticsBackgroundIndex: false,
  }]);
  changes.fire({ affectsConfiguration: section => section === 'agentDeck.privacy.maskEmails' });
  assert.equal(received[1].chatTitles, true);
  changes.fire({ affectsConfiguration: section => section === 'agentDeck.analytics.backgroundIndex' });
  assert.equal(received[2].analyticsBackgroundIndex, true);
  assert.equal(received[2].analytics, false);
  settings.dispose();
  assert.equal(changes.listeners.size, 0);

  const otherChanges = new EventEmitter();
  const otherWorkspace = { ...workspace, onDidChangeConfiguration: otherChanges.event };
  const { ExtensionSettingsService: OtherSettingsService } = loadExtensionModule(t, 'settings', { workspace: otherWorkspace });
  const otherSettings = new OtherSettingsService();
  assert.equal(changes.listeners.size, 0);
  assert.equal(otherChanges.listeners.size, 1);
  otherSettings.dispose();
});

test('Quota Nexus settings import retries incomplete writes and preserves explicit AgentDeck globals', async t => {
  const { importQuotaNexusSettings } = loadExtensionModule(t, 'quota-nexus-import', { ConfigurationTarget: { Global: 1 } });
  const legacy = new Map([
    ['antigravity.enable', { globalValue: false }],
    ['copilot.enable', { globalValue: true }],
    ['display.percentMode', { workspaceValue: 'left', defaultValue: 'used' }],
    ['statusBar.show', { globalValue: false }],
    ['statusBar.format', { globalValue: 'unsupported' }],
    ['refresh.activeInterval', { globalValue: 120_000 }],
  ]);
  const saved = new Map([['copilot.enable', false]]);
  const marker = new Map();
  const writes = [];
  let writeError = new Error('Fixture write failure');
  const workspace = {
    getConfiguration(section) {
      if (section === 'quotaNexus') return {
        inspect: key => legacy.get(key),
        update() { assert.fail('Quota Nexus settings must remain read-only.'); },
      };
      assert.equal(section, 'agentDeck');
      return {
        inspect: key => ({ globalValue: saved.get(key) }),
        async update(key, value, target) {
          assert.equal(target, 1);
          if (key === 'refresh.activeIntervalMs' && writeError) throw writeError;
          writes.push(key);
          saved.set(key, value);
        },
      };
    },
  };
  const state = { get: key => marker.get(key), update: async (key, value) => marker.set(key, value) };
  await assert.rejects(importQuotaNexusSettings(state, workspace), writeError);
  assert.equal(marker.size, 0);
  assert.equal(saved.get('antigravity.enable'), false);
  writeError = undefined;
  await importQuotaNexusSettings(state, workspace);
  assert.deepEqual(writes, ['statusBar.show', 'antigravity.enable', 'refresh.activeIntervalMs']);
  assert.equal(saved.get('copilot.enable'), false);
  assert.equal(saved.get('refresh.activeIntervalMs'), 120_000);
  assert.deepEqual([...marker], [['agentDeck.quotaNexusSettingsImported', true]]);

  saved.delete('statusBar.show');
  await importQuotaNexusSettings(state, workspace);
  assert.equal(saved.has('statusBar.show'), false);
});

test('Quota Nexus history import retries operational failures and records permanently unreadable source once', async t => {
  const root = await tempDirectory(t, 'AgentDeck import marker ');
  const { importQuotaNexusHistory } = loadExtensionModule(t, 'quota-nexus-import', { env: { appRoot: root } });
  const source = require('../dist/runtime/quota-nexus-state');
  const operationalError = new Error('Fixture temporary failure');
  const readHistory = t.mock.method(source, 'readQuotaNexusHistory', async () => { throw operationalError; });
  const marker = new Map([['agentDeck.quotaNexusSettingsImported', true]]);
  const context = {
    globalState: { get: key => marker.get(key), update: async (key, value) => marker.set(key, value) },
    globalStorageUri: { scheme: 'file', with: () => ({ fsPath: join(root, 'AgentDeck scratch') }) },
  };
  const messages = [];
  const report = message => messages.push(message);
  await assert.rejects(importQuotaNexusHistory(context, report), operationalError);
  assert.equal(marker.has('agentDeck.quotaNexusImported'), false);

  readHistory.mock.mockImplementation(async () => { throw new source.UnreadableQuotaNexusSource('Quota Nexus state is invalid.'); });
  await importQuotaNexusHistory(context, report);
  await importQuotaNexusHistory(context, report);
  assert.equal(marker.get('agentDeck.quotaNexusImported'), true);
  assert.equal(readHistory.mock.callCount(), 2);
  assert.deepEqual(messages, ['Quota Nexus history import skipped. Quota Nexus state is invalid.']);
});

test('status bar favors live saved readings and excludes expired and cached quota from the active summary', t => {
  class MarkdownString {
    value = '';
    text = [];

    appendText(text) {
      this.text.push(text);
      this.value += text.replaceAll(/[\\[\]()*]/g, '\\$&');
      return this;
    }

    appendMarkdown(markdown) {
      this.value += markdown;
      return this;
    }
  }
  const { StatusBarController } = loadExtensionModule(t, 'status-bar', { MarkdownString });
  const now = Date.parse('2026-12-03T10:00:00Z');
  const iso = timestamp => new Date(timestamp).toISOString();
  const window = (usedPercent, reset) => ({ kind: 'primary', usedPercent, durationMinutes: 300, resetsAt: iso(reset) });
  const statusItem = () => ({
    show() { this.visible = true; },
    hide() { this.visible = false; },
    dispose: t.mock.fn(),
  });
  const item = statusItem();
  const context = statusItem();
  const status = new StatusBarController(item, context, () => now);
  assert.equal(item.command, 'agentDeck.open');
  const display = { show: true, format: 'descriptive', percentMode: 'used', contextDisplay: 'auto' };
  status.configure(display);
  assert.equal(item.visible, true);
  assert.equal(context.visible, false);
  const copilot = { provider: 'copilot', status: 'available', observedAt: iso(now), windows: [window(40, now + 60_000)],
    premium: { used: 40, limit: 100, unit: 'requests' } };
  const histories = new Map([[copilot, [{ ...copilot.windows[0], observedAt: now - 5 * 60_000,
    resetsAt: now + 60_000, usedPercent: 38 }]]]);
  status.update({
    profiles: {
      codex: { provider: 'codex', status: 'available', observedAt: iso(now), windows: [window(80, now + 60_000)],
        context: { active: { usedPercent: 51, capacityTokens: 200_000, observedAt: iso(now - 16 * 60_000) } } },
      claude: { provider: 'claude', status: 'available', observedAt: iso(now), windows: [], context: {
        usedPercent: 24, usedTokens: 25_000, capacityTokens: 100_000, model: 'Claude Fixture', reasoningEffort: 'high',
        observedAt: iso(now - 60_000),
      } },
      antigravity: { provider: 'antigravity', status: 'unavailable' },
      copilot,
    },
    accounts: [
      { provider: 'codex', accountLabel: 'Work', isActive: true, status: 'available', source: 'oauth-api',
        windows: [window(62, now - 1)], observedAt: iso(now) },
      { provider: 'codex', accountId: 'personal', accountLabel: '[Sign in](command:agentDeck.uninstall)\n|\u202E# injected heading',
        isActive: false, status: 'available', source: 'cached-inactive',
        windows: [window(100, now + 60_000)], observedAt: 'invalid' },
    ],
  }, histories);
  assert.equal(item.text, '$(dashboard) Codex reset due · Copilot 40% used');
  assert.equal(context.text, '$(symbol-numeric) Claude 24%');
  assert.equal(context.tooltip, [
    'Claude Code context window · 24% used',
    'Claude Fixture · high effort',
    `${(25_000).toLocaleString()} / ${(100_000).toLocaleString()} tokens used · ${(75_000).toLocaleString()} left in model window`,
    `Last received ${new Date(now - 60_000).toLocaleString()}`,
  ].join('\n'));
  assert.equal(context.visible, true);
  assert.equal(item.backgroundColor, undefined);
  assert.deepEqual(item.tooltip.isTrusted,
    { enabledCommands: ['agentDeck.open', 'agentDeck.refresh', 'agentDeck.togglePercentMode', 'agentDeck.snoozeAlerts'] });
  assert.doesNotMatch(item.tooltip.value, /command:agentDeck\.openAnalytics/);
  status.configure({ ...display, analyticsEnabled: true });
  assert.match(item.tooltip.value, /\[Usage Analytics\]\(command:agentDeck\.openAnalytics\)/);
  assert.ok(item.tooltip.isTrusted.enabledCommands.includes('agentDeck.openAnalytics'));
  assert.match(item.tooltip.value, /● Codex .*Work/);
  assert.match(item.tooltip.value, /\| Window \| Quota \| Reset \|\n\| :--- \| :--- \| :--- \|/);
  assert.ok(item.tooltip.value.includes('| 5-hour | — | Reset due |'));
  assert.ok(item.tooltip.text.includes('Codex local profile'));
  assert.ok(item.tooltip.value.includes('| 5-hour | `[########--]` 80% used'));
  assert.ok(item.tooltip.text.includes('○ Codex ([Sign in](command:agentDeck.uninstall) | # injected heading)'));
  assert.doesNotMatch(item.tooltip.value, /\u202e|Invalid Date/u);
  assert.ok(item.tooltip.text.some(text => text.includes('· Cached')));
  assert.ok(item.tooltip.text.some(text => text.includes('100% used (0% left) · Limit reached')));
  const resetLabel = `Resets in 1m (${new Date(now + 60_000).toLocaleString()})`;
  assert.ok(item.tooltip.text.includes(resetLabel));
  assert.ok(item.tooltip.text.some(text => text.includes('24%/hr · At this pace it lasts until the reset')));
  assert.doesNotMatch(item.tooltip.value, /\]\(command:agentDeck\.uninstall\)/);
  status.configure({ ...display, percentMode: 'left', format: 'compact', contextDisplay: 'all' });
  assert.equal(item.text, '$(dashboard) CX reset due · CP 60%↓');
  assert.match(item.tooltip.value, /Show used instead/);
  assert.ok(item.tooltip.value.includes('`[######----]` 60% left'));
  assert.ok(item.tooltip.text.includes('60% left (40% used)'));
  assert.ok(item.tooltip.value.includes('`[----------]` 0% left'));
  assert.ok(item.tooltip.text.includes('0% left (100% used) · Limit reached'));
  assert.equal(context.text, '$(symbol-numeric) Claude 24% · Codex 51%');
  status.configure({ ...display, format: 'minimal', contextDisplay: 'codex' });
  assert.equal(item.text, '$(dashboard) ↑ CX reset due · CP 40%');
  assert.equal(context.text, '$(symbol-numeric) Codex 51%');
  assert.equal(context.tooltip, [
    'Codex context window · 51% used',
    `${(200_000).toLocaleString()} token context window`,
    `Last received ${new Date(now - 16 * 60_000).toLocaleString()}`,
  ].join('\n'));
  status.configure({ ...display, show: false });
  assert.equal(item.visible, false);
  assert.equal(context.visible, true);
  status.configure({ ...display, contextDisplay: 'off' });
  assert.equal(item.visible, true);
  assert.equal(context.visible, false);
  status.updateActivity({ activeCount: 2, muted: true });
  assert.match(item.text, /● 2 live · \$\(bell-slash\)$/);
  assert.match(item.tooltip.value, /Unmute alerts/);
  status.updateActivity({ activeCount: 2, muted: false, snoozedUntil: iso(now + 60_000) });
  assert.match(item.text, /\$\(bell-slash\)$/);
  assert.match(item.tooltip.value, /Snoozed until/);
  assert.match(item.tooltip.value, /End snooze/);
  status.updateActivity({ activeCount: 2, muted: false, snoozedUntil: 'indefinite' });
  assert.match(item.tooltip.value, /Snoozed until resumed/);
  assert.match(item.tooltip.value, /End snooze/);
  assert.equal(item.backgroundColor, undefined);

  const nextCodex = { provider: 'codex', status: 'no-data' };
  const nextAccount = { provider: 'codex', accountId: 'new', accountLabel: 'New active account', isActive: true,
    status: 'available', source: 'oauth-api', windows: [window(21, now + 60_000)], observedAt: iso(now) };
  status.updateProvider(nextCodex, [nextAccount], new Map());
  assert.match(item.text, /Codex 21% used · Copilot 40% used/);
  assert.match(item.tooltip.value, /New active account/);
  assert.doesNotMatch(item.tooltip.value, /Work|injected heading/);
  assert.ok(item.tooltip.text.some(text => text.includes('24%/hr · At this pace it lasts until the reset')));
  status.updateProvider(nextCodex, undefined, new Map());
  assert.match(item.tooltip.value, /New active account/);
  status.updateProvider({ provider: 'codex', status: 'unavailable', disabled: true }, [], new Map());
  assert.doesNotMatch(item.tooltip.value, /New active account/);
  assert.match(item.text, /Copilot 40% used/);
  status.updateProvider({ ...copilot, windows: [{ ...copilot.windows[0], resetsAt: null }],
    premium: { ...copilot.premium, resetDate: '2027-01-01' } }, [], new Map());
  assert.match(item.text, /Copilot 40% used/);
  assert.match(item.tooltip.value, /\| Reset date 2027-01-01 \|/);
  assert.doesNotMatch(item.tooltip.value, /Resets in|Reset due/);
  status.dispose();
  assert.equal(item.dispose.mock.callCount(), 1);
  assert.equal(context.dispose.mock.callCount(), 1);
});

test('dashboard publishes cached quota after ready, routes settings, and releases a stale view', async t => {
  const executeCommand = t.mock.fn(async () => { throw Object.assign(new Error('private/path'), { code: 'EACCES' }); });
  const { Dashboard } = loadExtensionModule(t, 'dashboard', { commands: { executeCommand } });
  const toggleMaskEmails = t.mock.fn(async () => ({ enabled: true, maskEmails: false }));
  const dashboard = new Dashboard('https://fixture.invalid/extension', () => [], {
    chatTitles: { enabled: true, maskEmails: true }, toggleMaskEmails,
  });
  t.after(() => dashboard.dispose());
  const first = webviewFixture();
  dashboard.resolveWebviewView(first.view);
  dashboard.update({ provider: 'codex', status: 'no-data' });
  const refresh = t.mock.fn();
  dashboard.onRefresh(refresh);
  first.receive({ type: 'quotas:refresh' });
  first.receive({ type: 'ui:openSettings' });
  assert.equal(refresh.mock.callCount(), 0);
  assert.equal(executeCommand.mock.callCount(), 0);
  assert.deepEqual(first.messages, []);

  first.receive({ type: 'ready', tab: 'quotas' });
  assert.deepEqual(first.messages.slice(0, 2), [
    { type: 'quotas:display', percentMode: 'used' },
    { type: 'quotas:profile', snapshot: { provider: 'codex', status: 'no-data', pace: {} } },
  ]);
  first.receive({ type: 'accounts:read', provider: 'codex' });
  assert.deepEqual(first.messages.at(-1), { type: 'accounts:readRejected' });
  first.receive({ type: 'quotas:refresh' });
  assert.equal(refresh.mock.callCount(), 1);
  first.receive({ type: 'ui:openSettings', query: '@ext:another.extension' });
  assert.equal(executeCommand.mock.callCount(), 0);
  first.receive({ type: 'ui:openSettings', query: 'quota' });
  assert.deepEqual(executeCommand.mock.calls[0].arguments, ['workbench.action.openSettings', '@ext:juhidx.agentdeck quota']);
  await eventually(() => first.messages.at(-1)?.scope === 'settings');
  assert.deepEqual(first.messages.at(-1), { type: 'ui:feedback', scope: 'settings', level: 'error',
    message: 'Could not open AgentDeck settings.', code: 'EACCES' });
  first.receive({ type: 'ui:togglePercentMode' });
  await eventually(() => first.messages.at(-1)?.scope === 'quotaDisplay');
  assert.deepEqual(executeCommand.mock.calls[1].arguments, ['agentDeck.togglePercentMode']);
  assert.deepEqual(first.messages.at(-1), { type: 'ui:feedback', scope: 'quotaDisplay', level: 'error',
    message: 'Could not change the quota percentage display.', code: 'EACCES' });
  assert.deepEqual(first.messages.find(message => message.type === 'ui:maskEmails'), { type: 'ui:maskEmails', enabled: true });
  first.receive({ type: 'ui:toggleMaskEmails' });
  await eventually(() => first.messages.at(-1)?.type === 'ui:maskEmailsSaved');
  assert.equal(toggleMaskEmails.mock.callCount(), 1);
  assert.deepEqual(first.messages.slice(-3), [
    { type: 'live:clearTitles' }, { type: 'ui:maskEmails', enabled: false }, { type: 'ui:maskEmailsSaved' },
  ]);
  first.receive({ type: 'ui:openHookSetup' });
  await eventually(() => first.messages.at(-1)?.scope === 'hookSetup');
  assert.deepEqual(executeCommand.mock.calls[2].arguments,
    ['markdown.showPreview', 'https://fixture.invalid/extension/docs/HOOK-MIGRATION.md']);
  assert.deepEqual(first.messages.at(-1), { type: 'ui:feedback', scope: 'hookSetup', level: 'error',
    message: 'Could not open the hook setup guide.', code: 'EACCES' });

  const next = webviewFixture();
  dashboard.resolveWebviewView(next.view);
  first.receive({ type: 'quotas:refresh' });
  first.dispose();
  next.receive({ type: 'ready' });
  dashboard.refreshFailed(Object.assign(new Error('private/path'), { code: 'EACCES' }));
  assert.equal(refresh.mock.callCount(), 1);
  assert.deepEqual(next.messages.at(-1), { type: 'ui:feedback', scope: 'quotas', level: 'error',
    message: 'Quota refresh failed. Try again.', code: 'EACCES' });
});

test('sidebar copies cached quotas with independent saved accounts and reports clipboard failures', async t => {
  const writeText = t.mock.fn(async () => {});
  const { Dashboard } = loadExtensionModule(t, 'dashboard', { env: { clipboard: { writeText } } });
  const dashboard = new Dashboard('https://fixture.invalid/extension', () => [], {
    chatTitles: { enabled: true, maskEmails: true },
  });
  t.after(() => dashboard.dispose());
  const fixture = webviewFixture();
  dashboard.resolveWebviewView(fixture.view);
  fixture.receive({ type: 'ui:copySummary' });
  assert.equal(writeText.mock.callCount(), 0);
  fixture.receive({ type: 'ready' });
  const now = Date.now();
  const observedAt = new Date(now).toISOString();
  const window = { kind: 'primary', durationMinutes: 300, usedPercent: 70, resetsAt: new Date(now + 3_600_000).toISOString() };
  const saved = { provider: 'codex', accountId: 'private-id', accountLabel: 'Work employer@example.test',
    isActive: true, status: 'available', source: 'oauth-api', windows: [window], observedAt };
  dashboard.update({ provider: 'codex', status: 'available', observedAt, windows: [
    { ...window, usedPercent: 90 },
    { ...window, kind: 'secondary', durationMinutes: 10_080, usedPercent: 22 },
  ] });
  dashboard.update({ provider: 'copilot', status: 'available', windows: [window], observedAt,
    premium: { used: 70, limit: 100, unit: 'requests', resetDate: '2027-01-01' } });
  dashboard.updateSavedAccounts([
    { card: saved, history: [] },
    { card: { ...saved, accountId: 'personal', accountLabel: 'Personal', isActive: false, source: 'cached-inactive',
      windows: [{ ...window, kind: 'secondary', durationMinutes: 10_080, resetsAt: new Date(now - 3_600_000).toISOString() }] }, history: [] },
    { card: { ...saved, accountId: 'no-data', accountLabel: 'Spare', isActive: false, status: 'unavailable', windows: [] }, history: [] },
  ]);
  dashboard.updatePercentMode('left');
  fixture.receive({ type: 'ui:copySummary' });
  await eventually(() => fixture.messages.at(-1)?.scope === 'summary');
  assert.equal(fixture.messages.at(-1).message, 'Quota summary copied.');
  const summary = writeText.mock.calls[0].arguments[0];
  assert.match(summary, /AgentDeck quota summary/);
  assert.match(summary, /Codex \(local profile\).*\n {2}Weekly.*78% left \(22% used\)/);
  assert.doesNotMatch(summary, /90% used/);
  assert.match(summary, /Codex — Work \[email\] \(active\).*\n {2}5-hour · \[###-------\] 30% left \(70% used\).*Resets/);
  assert.match(summary, /Codex — Personal \(cached\).*\n {2}Weekly · Reset due/);
  assert.match(summary, /Codex — Spare.*\n {2}Quota unavailable/);
  assert.match(summary, /GitHub Copilot.*[\s\S]*Reset date 2027-01-01/);
  assert.doesNotMatch(summary, /employer@example|private-id/);
  writeText.mock.mockImplementationOnce(async () => { throw Object.assign(new Error('private/path'), { code: 'EACCES' }); });
  fixture.receive({ type: 'ui:copySummary' });
  await eventually(() => fixture.messages.at(-1)?.level === 'error');
  assert.deepEqual(fixture.messages.at(-1), { type: 'ui:feedback', scope: 'summary', level: 'error',
    message: 'Could not copy the quota summary.', code: 'EACCES' });
});

test('account reads preserve request identity and return sanitized failure independently of action state', async t => {
  const { AccountManager } = loadExtensionModule(t, 'account-manager');
  const error = Object.assign(new Error('private/path'), { code: 'EPERM' });
  const list = t.mock.fn(() => Promise.reject(error));
  const messages = [];
  const vaults = new AccountVaultRegistry([{ provider: 'codex', list }]);
  const manager = new AccountManager(vaults,
    async () => assert.fail('Read must not refresh quotas.'), message => messages.push(message), {});
  t.after(() => manager.dispose());
  const request = { type: 'accounts:read', provider: 'codex', requestId: '00000000-0000-4000-8000-000000000001' };
  await manager.handle(request);
  assert.equal(list.mock.callCount(), 1);
  assert.equal(manager.isBusy(), false);
  assert.deepEqual(messages, [{ ...request, type: 'accounts:details', status: 'unavailable',
    message: 'Could not read saved accounts. Use Refresh All to try again.', code: 'EPERM' }]);
});

test('editor focus clears its suppression lease on blur and disposal', async t => {
  const home = join(await tempDirectory(t, 'AgentDeck focus controller '), 'agentdeck');
  withEnvOverrides(t, { AGENTDECK_HOME: home });
  await updateAlertSettings({ suppressWhenEditorFocused: true }, home);
  const changes = new EventEmitter();
  const { EditorFocusReporter } = loadExtensionModule(t, 'focus', {
    window: { onDidChangeWindowState: changes.event, state: { focused: true } },
  });
  const reporter = new EditorFocusReporter();
  try {
    await eventually(() => hasFocusedEditor(home));
    changes.fire({ focused: false });
    await eventually(async () => !(await hasFocusedEditor(home)));
    changes.fire({ focused: true });
    await eventually(() => hasFocusedEditor(home));
  } finally {
    reporter.dispose();
    await eventually(async () => !(await hasFocusedEditor(home)));
  }
  assert.equal(changes.listeners.size, 0);
});

test('Claude profile pace uses its original quota observation after a context-only update', () => {
  const now = Date.parse('2026-12-03T10:00:00Z');
  const resetsAt = now + 60 * 60_000;
  const window = { kind: 'primary', usedPercent: 40, durationMinutes: 300, resetsAt: new Date(resetsAt).toISOString() };
  const history = [
    { ...window, resetsAt, usedPercent: 20, observedAt: now - 30 * 60_000 },
    { ...window, resetsAt, observedAt: now - 20 * 60_000 },
  ];
  const profile = { provider: 'claude', status: 'available', observedAt: new Date(now).toISOString(), windows: [window] };
  assert.deepEqual(projectQuotaPace(profile, history, now), { primary: { elapsedPercent: 80 } });
  assert.equal(projectQuotaPace({ ...profile, accountId: 'claude-work' }, history, now).primary.burnRatePerHour, 40);
});

test('dashboard mirrors live active and waiting session count on the Activity Bar view badge', async t => {
  const root = await tempDirectory(t, 'AgentDeck activity bar badge ');
  const env = fixtureEnvironment(root);
  const keys = ['AGENTDECK_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ANTIGRAVITY_CONFIG_DIR', 'CURSOR_HOME', 'KIMI_CODE_HOME',
    'COPILOT_HOME', 'USERPROFILE', 'HOME'];
  withEnvOverrides(t, Object.fromEntries(keys.map(key => [key, env[key]])));
  const { Dashboard } = loadExtensionModule(t, 'dashboard');
  const dashboard = new Dashboard('https://fixture.invalid/extension', () => [], {
    chatTitles: { enabled: true, maskEmails: true },
  });
  t.after(() => dashboard.dispose());

  const statuses = [];
  const first = webviewFixture();
  dashboard.resolveWebviewView(first.view);
  assert.equal(first.view.badge, undefined);

  const now = Date.now();
  await storeEvent({ provider: 'codex', sessionId: 'badge-s1', occurredAt: new Date(now).toISOString(),
    kind: 'agent.active', sourceEvent: 'UserPromptSubmit' }, env.AGENTDECK_HOME);
  const listener = status => statuses.push(status);
  dashboard.trackActivityStatus(listener);
  await eventually(() => first.view.badge?.value === 1);
  assert.deepEqual(first.view.badge, { value: 1, tooltip: '1 active or waiting session' });
  assert.equal(statuses.at(-1).activeCount, 1);

  await storeEvent({ provider: 'claude', sessionId: 'badge-s2', occurredAt: new Date(now + 1000).toISOString(),
    kind: 'agent.needsInput', sourceEvent: 'Notification' }, env.AGENTDECK_HOME);
  dashboard.trackActivityStatus(undefined);
  dashboard.trackActivityStatus(listener);
  await eventually(() => first.view.badge?.value === 2);
  assert.deepEqual(first.view.badge, { value: 2, tooltip: '2 active or waiting sessions' });

  const swappedStatuses = [];
  dashboard.trackActivityStatus(status => swappedStatuses.push(status));
  assert.equal(swappedStatuses.at(-1).activeCount, 2);

  const replacement = webviewFixture();
  dashboard.resolveWebviewView(replacement.view);
  assert.deepEqual(replacement.view.badge, { value: 2, tooltip: '2 active or waiting sessions' });

  await storeEvent({ provider: 'codex', sessionId: 'badge-s1', occurredAt: new Date(now + 2000).toISOString(),
    kind: 'agent.finished', sourceEvent: 'Stop' }, env.AGENTDECK_HOME);
  await storeEvent({ provider: 'claude', sessionId: 'badge-s2', occurredAt: new Date(now + 2000).toISOString(),
    kind: 'agent.finished', sourceEvent: 'Stop' }, env.AGENTDECK_HOME);
  dashboard.trackActivityStatus(undefined);
  dashboard.trackActivityStatus(listener);
  await eventually(() => replacement.view.badge === undefined);
  assert.deepEqual(first.view.badge, { value: 2, tooltip: '2 active or waiting sessions' });
});
