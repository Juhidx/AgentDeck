const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { defaultHookMigrationService } = require('../dist/runtime/hooks/config');
const { installRuntime } = require('../dist/runtime/install');
const { withEnvOverrides } = require('./helpers/fixture.cjs');
const { temporaryHomes, run, success, readJson } = require('./helpers/hooks.cjs');

test('Antigravity cutover isolates scopes, preserves user hooks, and rolls back safely', async t => {
  const { env, home } = await temporaryHomes(t);
  const directory = join(home, 'project');
  const global = join(env.ANTIGRAVITY_CONFIG_DIR, 'hooks.json');
  const local = join(directory, '.agents', 'hooks.json');
  await Promise.all([env.ANTIGRAVITY_CONFIG_DIR, join(directory, '.agents')].map(path => fs.mkdir(path, { recursive: true })));
  const beat = 'node "C:/Some User/.local/share/frenemy/2.0.0/snitch/hooks/agent-beat.mjs" agy';
  const notifier = { type: 'command', command: 'node "C:/Some User/.vscode/extensions/kamalpulaparthi.notifier-0.3.1/bin/notifier.js" dispatch antigravity' };
  const userHook = { type: 'command', command: 'custom-handler' };
  const grouped = (...hooks) => [{ matcher: '*', hooks }];
  const source = {
    snitch: {
      PreInvocation: [{ type: 'command', command: beat + ' beat' }],
      PostToolUse: grouped(userHook, { type: 'command', command: beat }),
      Stop: [{ type: 'command', command: beat + ' done' }],
    },
    other: { Stop: [userHook] },
  };
  const localSource = {
    notifier: { PreToolUse: grouped(notifier), Stop: grouped(notifier, userHook) },
    PostToolUse: grouped(notifier, userHook),
  };
  const localBytes = JSON.stringify(localSource);
  await Promise.all([fs.writeFile(global, JSON.stringify(source)), fs.writeFile(local, localBytes)]);
  const workspaceArgs = ['--workspace', directory];
  const preview = success(run(env, 'hooks', 'plan', 'antigravity', '--replace-legacy'));
  assert.deepEqual(preview.legacy.map(({ event, owner }) => [event, owner]), [['PostToolUse', 'Frenemy'], ['Stop', 'Frenemy']]);
  assert.deepEqual(await readJson(global), source);
  success(run(env, 'runtime', 'install'));
  assert.match(run(env, 'hooks', 'apply', 'antigravity').stderr, /legacy hooks/);
  const applied = success(run(env, 'hooks', 'apply', 'antigravity', '--replace-legacy'));
  assert.equal(await fs.readFile(local, 'utf8'), localBytes);
  const active = await readJson(global);
  assert.deepEqual(active.snitch, { PreInvocation: source.snitch.PreInvocation, PostToolUse: grouped(userHook) });
  assert.deepEqual(active.other, source.other);
  assert.equal(active.agentdeck.PreInvocation[0].timeout, 5);
  assert.equal(active.agentdeck.PostToolUse[0].matcher, '*');
  assert.equal(active.agentdeck.Stop[0].type, 'command');
  await fs.writeFile(global, JSON.stringify({ ...active, agentdeck: {
    ...active.agentdeck, Stop: [{ hooks: [...active.agentdeck.Stop, userHook] }],
  } }));
  success(run(env, 'hooks', 'apply', 'antigravity'));
  const normalized = await readJson(global);
  assert.deepEqual(normalized.agentdeck.Stop, [{ hooks: [userHook] }, ...active.agentdeck.Stop]);
  // Restore the exact managed revision for the rollback checks below.
  await fs.writeFile(global, JSON.stringify(active, null, 2) + '\n');
  assert.deepEqual(success(run(env, 'hooks', 'apply', 'antigravity', '--replace-legacy')).changes, []);
  const appliedLocal = success(run(env, 'hooks', 'apply', 'antigravity', '--replace-legacy', ...workspaceArgs));
  assert.equal(appliedLocal.legacy.length, 3);
  const localActive = await readJson(local);
  assert.deepEqual(localActive.notifier, { Stop: grouped(userHook) });
  assert.deepEqual(localActive.PostToolUse, grouped(userHook));
  assert.deepEqual(localActive.agentdeck, active.agentdeck);
  assert.match(run(env, 'hooks', 'rollback', 'antigravity', appliedLocal.backup).stderr, /does not match/);
  await fs.appendFile(local, '\n');
  const edited = await fs.readFile(local);
  assert.match(run(env, 'hooks', 'rollback', 'antigravity', appliedLocal.backup, ...workspaceArgs).stderr, /changed after this backup/);
  assert.deepEqual(await fs.readFile(local), edited);
  success(run(env, 'hooks', 'remove', 'antigravity', ...workspaceArgs));
  delete localActive.agentdeck;
  assert.deepEqual(await readJson(local), localActive);
  success(run(env, 'hooks', 'rollback', 'antigravity', applied.backup));
  assert.deepEqual(await readJson(global), source);

  const disabled = { ...source, agentdeck: { ...active.agentdeck, enabled: false, Stop: [...active.agentdeck.Stop, userHook] } };
  const disabledBytes = JSON.stringify(disabled);
  await fs.writeFile(global, disabledBytes);
  const disabledPreview = success(run(env, 'hooks', 'plan', 'antigravity', '--replace-legacy'));
  assert.match(disabledPreview.notice, /namespace is disabled/);
  assert.ok(disabledPreview.legacy.length > 0);
  const refused = run(env, 'hooks', 'apply', 'antigravity', '--replace-legacy');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /namespace is disabled/);
  assert.equal(await fs.readFile(global, 'utf8'), disabledBytes);
  success(run(env, 'hooks', 'remove', 'antigravity'));
  assert.deepEqual(await readJson(global), { ...source, agentdeck: { enabled: false, Stop: [userHook] } });
});

test('Claude cutover replaces Frenemy substart and subdone and preserves custom sibling hooks', async t => {
  const { env } = await temporaryHomes(t);
  const path = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const reporter = 'node "C:/Some User/.local/share/frenemy/2.0.0/snitch/hooks/claude-beat.mjs"';
  const userHook = { type: 'command', command: 'node "C:/Some User/custom/claude-beat.mjs" substart' };
  const source = { hooks: {
    SubagentStart: [{ matcher: '*', hooks: [userHook, { type: 'command', command: `${reporter} substart` }] }],
    SubagentStop: [{ hooks: [{ type: 'command', command: `${reporter} subdone` }] }],
  } };
  await fs.writeFile(path, JSON.stringify(source));
  const expected = ['SubagentStart', 'SubagentStop'];
  const plan = success(run(env, 'hooks', 'plan', 'claude', '--replace-legacy'));
  assert.deepEqual(plan.legacy.map(entry => entry.event), expected);
  success(run(env, 'runtime', 'install'));
  assert.match(run(env, 'hooks', 'apply', 'claude').stderr, /legacy hooks/);
  const applied = success(run(env, 'hooks', 'apply', 'claude', '--replace-legacy'));
  const active = await readJson(path);
  assert.deepEqual(active.hooks.SubagentStart[0], { matcher: '*', hooks: [userHook] });
  assert.equal(active.hooks.SubagentStart.length, 2);
  assert.equal(active.hooks.SubagentStop.length, 1);
  success(run(env, 'hooks', 'rollback', 'claude', applied.backup));
  assert.deepEqual(await readJson(path), source);
});

test('previews Codex cutover, removes only recognized helpers and reruns idempotently', async t => {
  const { env } = await temporaryHomes(t);
  const config = join(env.CODEX_HOME, 'hooks.json');
  const notifierPath = join(env.CODEX_HOME, 'extensions', 'kamalpulaparthi.notifier-0.3.1', 'bin', 'notifier.js');
  const notifier = `${JSON.stringify(process.execPath)} ${JSON.stringify(notifierPath)} dispatch codex`;
  const frenemyPath = 'C:/Users/example/.local/share/frenemy/2.0.0/snitch/hooks/agent-beat.mjs';
  const keep = { type: 'command', command: 'notify-mine', commandWindows: 'notify-mine.exe' };
  const similar = { type: 'command', command: `${JSON.stringify(process.execPath)} "C:/other/bin/notifier.js" dispatch codex` };
  const source = {
    description: 'private settings',
    hooks: {
      Stop: [{ matcher: 'custom', hooks: [keep, { type: 'command', command: notifier, commandWindows: notifier }] }],
      PostToolUse: [{ hooks: [{ type: 'command', command: `node "${frenemyPath}" codex` }, similar] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [keep] }],
    },
  };
  await fs.writeFile(config, JSON.stringify(source));
  const plan = success(run(env, 'hooks', 'plan', 'codex', '--replace-legacy'));
  assert.equal(plan.legacy.length, 2);
  assert.match(plan.notice, /\/hooks/);
  assert.ok(plan.changes.some(change => change.action === 'remove' && change.owner === 'Frenemy'));
  await assert.rejects(fs.stat(env.AGENTDECK_HOME), { code: 'ENOENT' });
  assert.deepEqual(await readJson(config), source);

  success(run(env, 'runtime', 'install'));
  assert.match(run(env, 'hooks', 'apply', 'codex').stderr, /legacy hooks/);
  const first = success(run(env, 'hooks', 'apply', 'codex', '--replace-legacy'));
  const installedBytes = await fs.readFile(config, 'utf8');
  const installed = JSON.parse(installedBytes);
  assert.equal(installed.description, source.description);
  assert.deepEqual(installed.hooks.PreToolUse, source.hooks.PreToolUse);
  assert.deepEqual(installed.hooks.Stop[0], { matcher: 'custom', hooks: [keep] });
  assert.equal(installed.hooks.Stop.length, 2);
  assert.deepEqual(installed.hooks.PostToolUse[0].hooks, [similar]);
  assert.equal(installed.hooks.PostToolUse[1].hooks[0].async, true);
  assert.equal(installed.hooks.Stop[1].hooks[0].async, undefined);
  assert.equal(installed.hooks.Interrupt[0].hooks[0].timeout, 3);
  assert.equal(installed.hooks.SessionEnd[0].hooks[0].timeout, 3);
  // An unrelated handler added after AgentDeck must not change its saved trust hash on re-apply.
  installed.hooks.Stop.push({ hooks: [{ type: 'command', command: 'my-custom-stop-handler' }] });
  const withAddedHandler = JSON.stringify(installed);
  await fs.writeFile(config, withAddedHandler);
  const second = success(run(env, 'hooks', 'apply', 'codex'));
  assert.deepEqual(second.changes, []);
  assert.equal(second.backup, undefined);
  assert.equal(await fs.readFile(config, 'utf8'), withAddedHandler);
  await fs.writeFile(config, installedBytes);
  success(run(env, 'hooks', 'rollback', 'codex', first.backup));
  assert.equal(await fs.readFile(config, 'utf8'), JSON.stringify(source));
});

test('Claude uninstall preserves permissions, third-party handlers, and matchers', async t => {
  const { env } = await temporaryHomes(t);
  const path = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const ownedByUser = { type: 'command', command: 'third-party hook-user-prompt.cjs' };
  const source = {
    permissions: { deny: ['Read(./secrets)'] },
    hooks: {
      UserPromptSubmit: [{ hooks: [ownedByUser] }],
      PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [ownedByUser] }],
      Notification: [{ matcher: 'idle_prompt', hooks: [ownedByUser] }],
    },
  };
  await fs.writeFile(path, JSON.stringify(source));
  success(run(env, 'runtime', 'install'));
  const applied = success(run(env, 'hooks', 'apply', 'claude'));
  const installed = await readJson(path);
  assert.equal(installed.hooks.Notification.length, 3);
  assert.ok(installed.hooks.StopFailure && installed.hooks.PostToolUseFailure && installed.hooks.SubagentStart);
  await fs.writeFile(path, JSON.stringify({ ...installed, model: 'user-change' }));
  assert.match(run(env, 'hooks', 'rollback', 'claude', applied.backup).stderr, /changed after this backup/);
  success(run(env, 'hooks', 'remove', 'claude'));
  assert.deepEqual(await readJson(path), { ...source, model: 'user-change' });
});

test('hook migrations retain the latest 25 backups and keep the latest edit reversible', async t => {
  const { env } = await temporaryHomes(t);
  success(run(env, 'runtime', 'install'));
  const directory = join(env.AGENTDECK_HOME, 'hook-backups');
  const config = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const original = '{"model":"fixture"}\n';
  await fs.writeFile(config, original);
  await fs.mkdir(directory);
  const ids = Array.from({ length: 26 }, (_, index) =>
    `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
  const stale = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const scratch = join(directory, `.agentdeck-${ids[0]}.tmp`);
  await fs.writeFile(scratch, 'interrupted write');
  await fs.utimes(scratch, stale, stale);
  for (const [index, id] of ids.entries()) {
    const path = join(directory, `${id}.json`);
    const time = new Date(stale.getTime() + index * 1000);
    await fs.writeFile(path, '{}');
    await fs.utimes(path, time, time);
  }
  await fs.writeFile(join(directory, 'keep.json'), '{}');

  const applied = success(run(env, 'hooks', 'apply', 'claude'));
  const retained = (await fs.readdir(directory)).sort();
  assert.deepEqual(retained, [...ids.slice(2).map(id => `${id}.json`), `${applied.backup}.json`, 'keep.json'].sort());
  assert.match(run(env, 'hooks', 'rollback', 'claude', ids[0]).stderr, /latest 25/);
  const backupPath = join(directory, `${applied.backup}.json`);
  const validBackup = await fs.readFile(backupPath);
  const installed = await fs.readFile(config);
  await fs.writeFile(backupPath, '{"truncated":');
  assert.match(run(env, 'hooks', 'rollback', 'claude', applied.backup).stderr, /backup does not match/);
  await fs.truncate(backupPath, 17 * 1024 * 1024);
  assert.match(run(env, 'hooks', 'rollback', 'claude', applied.backup).stderr, /backup does not match/);
  assert.deepEqual(await fs.readFile(config), installed);
  await fs.writeFile(backupPath, validBackup);
  success(run(env, 'hooks', 'rollback', 'claude', applied.backup));
  assert.equal(await fs.readFile(config, 'utf8'), original);
});

test('a failed or contended migration leaves the config intact and retains a backup', async t => {
  const { env } = await temporaryHomes(t);
  success(run(env, 'runtime', 'install'));
  const lock = join(env.CLAUDE_CONFIG_DIR, 'settings.json.agentdeck.lock');
  const path = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  await fs.writeFile(lock, String(process.pid));
  await fs.writeFile(path, '{"hooks":');
  assert.match(run(env, 'hooks', 'apply', 'claude').stderr, /holds/);
  await fs.unlink(lock);
  assert.match(run(env, 'hooks', 'apply', 'claude').stderr, /invalid JSON/);
  assert.equal(await fs.readFile(path, 'utf8'), '{"hooks":');

  const original = '{"model":"old"}';
  await fs.writeFile(path, original);
  withEnvOverrides(t, env);
  const realRename = fs.rename;
  const rename = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === path) throw Object.assign(new Error('simulated file in use'), { code: 'EPERM' });
    return realRename(from, to);
  });
  await assert.rejects(defaultHookMigrationService.configure('claude', 'apply'), /\(EPERM\)\. Backup [a-f0-9-]+/);
  rename.mock.restore();
  assert.equal(await fs.readFile(path, 'utf8'), original);

  const externalEdit = '{"model":"changed while applying"}';
  const realLink = fs.link;
  const link = t.mock.method(fs, 'link', async (from, to) => {
    if (to.startsWith(join(env.AGENTDECK_HOME, 'hook-backups'))) await fs.writeFile(path, externalEdit);
    await realLink(from, to);
  });
  await assert.rejects(defaultHookMigrationService.configure('claude', 'apply'), /Hook config was changed by another program/);
  link.mock.restore();
  assert.equal(await fs.readFile(path, 'utf8'), externalEdit);

  const applied = success(run(env, 'hooks', 'apply', 'claude'));
  success(run(env, 'hooks', 'rollback', 'claude', applied.backup));
  assert.equal(await fs.readFile(path, 'utf8'), externalEdit);
});

test('legacy matching accepts installed Node paths and rejects appended shell commands', () => {
  const { legacyHookMatcher } = require('../dist/runtime/hooks/legacy');
  const cmd = '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\fixture\\.local\\share\\frenemy\\2.0.0\\snitch\\hooks\\claude-beat.mjs" substart';
  assert.equal(legacyHookMatcher.matchFrenemyBeatCommand(cmd, 'claude-beat', /^substart$/), 'Frenemy');
  const notifier = '/usr/bin/node /home/fixture/.vscode/extensions/kamalpulaparthi.notifier-0.3.1/bin/notifier.js dispatch codex';
  assert.equal(legacyHookMatcher.matchNotifierCommand(notifier, 'codex'), 'Notifier');
  assert.equal(legacyHookMatcher.matchNotifierCommand(`${notifier} && echo extra`, 'codex'), undefined);
  const { windowsShellCommand, matchesWindowsShellArguments } = require('../dist/runtime/command-line');
  const args = ['C:\\nodejs\\node.exe', 'C:\\agentdeck\\launcher.cjs', 'hook', 'kimi', 'Stop'];
  const direct = windowsShellCommand(args);
  assert.equal(direct, 'C:/nodejs/node.exe C:/agentdeck/launcher.cjs hook kimi Stop');
  assert.ok(matchesWindowsShellArguments(direct, args.slice(1)));
});

test('uninstall removes owned hooks and MCP registrations, reporting files that could not be updated', async t => {
  const { env, home } = await temporaryHomes(t);
  env.CURSOR_HOME = join(home, 'cursor');
  env.KIMI_CODE_HOME = join(home, 'kimi');
  const workspaceHome = join(home, 'project');
  await fs.mkdir(workspaceHome);
  const config = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const claudeMcp = join(env.CLAUDE_CONFIG_DIR, '.claude.json');
  const codexMcp = join(env.CODEX_HOME, 'config.toml');
  const antigravityMcp = join(env.ANTIGRAVITY_CONFIG_DIR, 'mcp_config.json');
  const copilotMcp = join(env.COPILOT_HOME, 'mcp-config.json');
  const original = { permissions: { allow: ['Read'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-only' }] }] } };
  const originalMcp = { mcpServers: {
    notes: { url: 'https://fixture.invalid/mcp' },
    agy: { command: 'node', args: [join(home, 'frenemy', '2.0.0', 'tools', 'ask-agy-mcp.mjs')] },
  } };
  await Promise.all([fs.writeFile(config, JSON.stringify(original)), fs.writeFile(claudeMcp, JSON.stringify(originalMcp)),
    fs.writeFile(codexMcp, '[mcp_servers.notes]\nurl = "https://fixture.invalid/mcp"\n')]);
  success(run(env, 'runtime', 'install'));
  success(run(env, 'hooks', 'apply', 'claude'));
  success(run(env, 'hooks', 'apply', 'cursor', '--workspace', workspaceHome));
  success(run(env, 'mcp', 'apply', 'claude'));
  success(run(env, 'mcp', 'apply', 'codex'));
  success(run(env, 'mcp', 'apply', 'copilot'));
  const installed = await fs.readFile(config, 'utf8');
  const installedMcp = await fs.readFile(claudeMcp, 'utf8');
  assert.notEqual(run(env, 'uninstall', '--workspace', join(home, 'missing project')).status, 0);
  assert.equal(await fs.readFile(config, 'utf8'), installed);
  assert.equal(await fs.readFile(claudeMcp, 'utf8'), installedMcp);
  await fs.mkdir(env.ANTIGRAVITY_CONFIG_DIR);
  await fs.writeFile(antigravityMcp, '{"invalid":');
  const partial = run(env, 'uninstall', '--workspace', workspaceHome);
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /MCP cleanup failed for agy/);
  assert.equal(await fs.readFile(antigravityMcp, 'utf8'), '{"invalid":');
  const removed = JSON.parse(partial.stdout);
  assert.equal(removed.length, 5);
  assert.ok(removed.every(plan => plan.backup));
  assert.deepEqual(removed.filter(plan => plan.kind === 'mcp').map(plan => plan.driver), ['codex', 'claude', 'copilot']);
  assert.deepEqual(await readJson(config), original);
  assert.deepEqual(await readJson(claudeMcp), originalMcp);
  assert.doesNotMatch(await fs.readFile(codexMcp, 'utf8'), /launcher\.cjs/);
  assert.deepEqual(await readJson(copilotMcp), { mcpServers: {} });
  const claudeRemoval = removed.find(plan => plan.driver === 'claude');
  success(run(env, 'mcp', 'rollback', 'claude', claudeRemoval.backup));
  assert.equal(await fs.readFile(claudeMcp, 'utf8'), installedMcp);
  await fs.writeFile(antigravityMcp, '{"mcpServers":{}}\n');
  const retried = success(run(env, 'uninstall', '--workspace', workspaceHome));
  assert.deepEqual(retried.map(plan => plan.driver), ['claude']);
  assert.deepEqual(success(run(env, 'uninstall', '--workspace', workspaceHome)), []);
  await assert.rejects(fs.stat(env.KIMI_CODE_HOME), { code: 'ENOENT' });
});

test('OOP hook adapters extend dispatch and migration polymorphically through HookProviderRegistry', async t => {
  const { home, env } = await temporaryHomes(t);
  withEnvOverrides(t, env);

  const { JsonHookAdapter } = require('../dist/runtime/hooks/adapter');
  const { HookMigrationService } = require('../dist/runtime/hooks/config');
  const { HookDispatcher } = require('../dist/runtime/hooks/dispatch');
  const { defaultHookRegistry, HookProviderRegistry } = require('../dist/runtime/hooks/registry');

  assert.deepEqual(defaultHookRegistry.list().map(adapter => adapter.provider), ['codex', 'claude', 'antigravity', 'cursor', 'kimi']);
  assert.equal(defaultHookRegistry.get('cursor').supportsWorkspace, true);
  assert.equal(defaultHookRegistry.get('codex').supportsWorkspace, false);

  const customConfig = join(home, 'custom-hooks.json');
  class FixtureHookAdapter extends JsonHookAdapter {
    provider = 'codex';
    configPath() { return customConfig; }
    stdoutResponse(eventName) { return eventName === 'Stop' ? '{"ok":true}' : undefined; }
    normalizeEvent(eventName, input) {
      if (eventName !== 'Stop' || !input || typeof input !== 'object') return undefined;
      return {
        provider: 'codex',
        kind: 'agent.finished',
        sourceEvent: eventName,
        occurredAt: '2026-12-01T00:00:00.000Z',
        sessionId: String(input.session_id),
      };
    }
    planConfig({ snapshot, mode, launcher }) {
      const doc = this.parseJsonDocument(snapshot);
      const installed = doc.agentdeck === launcher;
      if (mode === 'remove') {
        if (!installed) return { changes: [], legacy: [] };
        const next = { ...doc };
        delete next.agentdeck;
        return { changes: [{ action: 'remove', event: 'Stop', owner: 'AgentDeck' }], legacy: [], content: `${JSON.stringify(next, null, 2)}\n` };
      }
      if (installed) return { changes: [], legacy: [] };
      return {
        changes: [{ action: 'add', event: 'Stop', owner: 'AgentDeck' }],
        legacy: [],
        content: `${JSON.stringify({ ...doc, agentdeck: launcher }, null, 2)}\n`,
      };
    }
  }

  const adapter = new FixtureHookAdapter();
  const registry = new HookProviderRegistry([adapter]);
  assert.throws(() => registry.register(adapter), /already registered/);

  const stdoutChunks = [];
  const storedEvents = [];
  const alertedEvents = [];
  const dispatcher = new HookDispatcher(registry, {
    env: { AGENTDECK_RELAY_JOB_ID: '57dc63be721f4a20' },
    writeStdout: text => stdoutChunks.push(text),
    readInput: async () => ({ session_id: 'oop-session' }),
    store: async event => { storedEvents.push(event); },
    notify: async event => { alertedEvents.push(event); },
  });
  await dispatcher.dispatch('codex', 'Stop');
  assert.deepEqual(stdoutChunks, ['{"ok":true}\n']);
  assert.equal(storedEvents.length, 1);
  assert.equal(storedEvents[0].sessionId, 'oop-session');
  assert.equal(storedEvents[0].relayJobId, '57dc63be721f4a20');
  assert.equal(alertedEvents.length, 1);
  assert.equal(alertedEvents[0].relayJobId, undefined);

  await installRuntime(process.execPath);
  const service = new HookMigrationService(registry);
  const applied = await service.configure('codex', 'apply');
  assert.equal(applied.changes.length, 1);
  assert.ok(applied.backup);
  assert.deepEqual((await service.configure('codex', 'apply')).changes, []);
  await service.rollback('codex', applied.backup);
  await assert.rejects(fs.stat(customConfig), { code: 'ENOENT' });
  await service.configure('codex', 'apply');
  const [removed] = await service.removeAll();
  assert.equal(removed.path, customConfig);
  assert.deepEqual(removed.changes, [{ action: 'remove', event: 'Stop', owner: 'AgentDeck' }]);
  assert.deepEqual(await service.removeAll(), []);
});
