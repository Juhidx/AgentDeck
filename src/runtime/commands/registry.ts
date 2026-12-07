import { print } from './output';
import { cliAccountVaults, runAccounts } from './accounts';
import { relayLaunchTokenEnv } from '../child-environment';

// Commands return false for invalid arguments. Operational failures reach the CLI error handler.
export type CliCommand = (options: string[]) => Promise<void | false>;

// Load command dependencies on demand so native hook dispatch stays lightweight.
export const cliCommands: ReadonlyMap<string, CliCommand> = new Map<string, CliCommand>([
  ['--version', async options => {
    if (options.length !== 0) return false;
    const { version } = require('../../../package.json') as { version: string };
    process.stdout.write(`${version}\n`);
  }],
  ['quotas', async options => {
    const { createQuotaCollectorRegistry } = require('../quotas/registry') as typeof import('../quotas/registry');
    const registry = createQuotaCollectorRegistry({ vaults: cliAccountVaults() });
    const provider = options[0]?.startsWith('--') ? 'codex' : (options.shift() ?? 'codex');
    const force = options.at(-1) === '--refresh';
    if (force) options.pop();
    if (registry.has(provider)) {
      if (options.length === 0) return print(await registry.collect(provider, force));
      const saved = registry.savedAccounts(provider);
      if (saved && options.length === 1 && options[0] === '--all-accounts') return print(await saved.collectAll(force));
      if (saved && options.length === 2 && options[0] === '--account' && options[1] && !options[1].startsWith('--')) {
        return print(await saved.collect(options[1], force));
      }
    }
    return false;
  }],
  ['claude-statusline', async options => {
    const { runClaudeStatusline, claudeStatuslineConfig } = require('../claude-statusline') as typeof import('../claude-statusline');
    if (options.length === 0) return runClaudeStatusline();
    if (options.length === 1 && options[0] === 'config') return print(await claudeStatuslineConfig());
    return false;
  }],
  ['events', async options => {
    if (options.length !== 0) return false;
    const { recentEvents } = require('../event-store') as typeof import('../event-store');
    print(await recentEvents());
  }],
  ['sessions', async options => {
    if (options.length !== 0) return false;
    const { readSessions } = require('../live') as typeof import('../live');
    return print(await readSessions());
  }],
  ['mcp', async options => {
    if (options.length !== 1) return runMcpConfig(options);
    const { runRelayStdio } = require('../relay/stdio') as typeof import('../relay/stdio');
    return runRelayStdio(options[0]);
  }],
  ['relay', async options => {
    const { runRelayCommand } = require('./relay') as typeof import('./relay');
    return runRelayCommand(options);
  }],
  ['relay-copilot-notify', async options => {
    if (options.length !== 1 || !options[0]) return false;
    const { runCopilotNotifyStdio } = require('../relay/stdio') as typeof import('../relay/stdio');
    return runCopilotNotifyStdio(options[0]);
  }],
  ['relay-agy-read', async options => {
    if (options.length !== 1 || !options[0]) return false;
    const { runAgyReadStdio } = require('../relay/stdio') as typeof import('../relay/stdio');
    return runAgyReadStdio(options[0]);
  }],
  ['relay-agy-worker', async options => {
    const { runAgyWorker } = require('../relay/providers/agy') as typeof import('../relay/providers/agy');
    await runAgyWorker(options);
  }],
  ['relay-claude-worker', async options => {
    const { runClaudeStagedWorker } = require('../relay/providers/claude-stage') as typeof import('../relay/providers/claude-stage');
    await runClaudeStagedWorker(options);
  }],
  ['relay-kimi-worker', async options => {
    const { runKimiWorker } = require('../relay/providers/kimi') as typeof import('../relay/providers/kimi');
    await runKimiWorker(options);
  }],
  ['relay-run', async options => {
    const [workspace, jobId] = options;
    const token = process.env[relayLaunchTokenEnv];
    delete process.env[relayLaunchTokenEnv];
    if (options.length !== 2 || !workspace || !jobId || !token) return false;
    const { DurableRelayJobs } = require('../relay/durable-jobs') as typeof import('../relay/durable-jobs');
    await new DurableRelayJobs().run(workspace, jobId, token);
  }],
  ['alerts', async options => {
    const { readAlerts, updateAlertSettings } = require('../alerts/store') as typeof import('../alerts/store');
    if (options.length === 0) return print(await readAlerts());
    if (options[0] === 'settings') {
      const update = Object.fromEntries(options.slice(1).map(option => {
        const separator = option.indexOf('=');
        const name = separator > 0 ? option.slice(0, separator) : '';
        const raw = option.slice(separator + 1);
        let value: unknown = raw;
        if (raw === 'true' || raw === 'false') value = raw === 'true';
        else if (/^\d+$/.test(raw)) value = Number(raw);
        return [name, value];
      }));
      const settings = await updateAlertSettings(update);
      const { startQuotaResetWatcher } = require('../quota-reset-watcher') as typeof import('../quota-reset-watcher');
      await startQuotaResetWatcher().catch(() => undefined);
      return print(settings);
    }
    return false;
  }],
  ['deliver-alert', async options => {
    if (options.length !== 1 || !options[0]) return false;
    const { deliverDesktopAlert } = require('../alerts/desktop') as typeof import('../alerts/desktop');
    return deliverDesktopAlert(options[0]);
  }],
  ['watch-quota-resets', async options => {
    if (options.length !== 0) return false;
    const { watchQuotaResets } = require('../quota-reset-watcher') as typeof import('../quota-reset-watcher');
    return watchQuotaResets();
  }],
  ['runtime', async options => {
    if (options.length !== 1) return false;
    if (options[0] === 'prepare-supervisor') {
      const { WindowsJobSupervisor } = require('../relay/windows-supervisor') as typeof import('../relay/windows-supervisor');
      return print({ supervisor: 'windows-job-object', path: await new WindowsJobSupervisor().prepare() });
    }
    const { installedRuntime, installRuntime } = require('../install') as typeof import('../install');
    if (options[0] === 'status') return print(await installedRuntime());
    if (options[0] === 'install') {
      const installation = await installRuntime(process.execPath);
      const { startQuotaResetWatcher } = require('../quota-reset-watcher') as typeof import('../quota-reset-watcher');
      await startQuotaResetWatcher().catch(() => undefined);
      return print(installation);
    }
    return false;
  }],
  ['hook', async options => {
    if (options.length !== 2) return false;
    const [provider, event] = options;
    const { isHookProvider } = require('../hooks/events') as typeof import('../hooks/events');
    // Hooks from a newer runtime can reach this CLI during an upgrade. Unknown providers and empty events exit quietly.
    if (isHookProvider(provider) && event) {
      const { dispatchHook } = require('../hooks/dispatch') as typeof import('../hooks/dispatch');
      await dispatchHook(provider, event);
    }
  }],
  ['uninstall', async options => {
    const [flag, workspace] = options;
    const validWorkspace = options.length === 2 && flag === '--workspace' && workspace && !workspace.startsWith('--');
    if (options.length !== 0 && !validWorkspace) return false;
    const { removeOwnedRegistrations } = require('../registration-cleanup') as typeof import('../registration-cleanup');
    const { removed, failures } = await removeOwnedRegistrations(workspace ? [workspace] : []);
    print(removed);
    if (failures.length) {
      process.stderr.write(failures.join('\n') + '\n');
      process.exitCode = 1;
    }
  }],
  ['hooks', runHookConfig],
  ['accounts', runAccounts],
]);

async function runMcpConfig(options: string[]): Promise<void | false> {
  const [mode, driver, flag, ...rest] = options;
  if (rest.length) return false;
  const { isRelayRoute } = require('../../shared/relay') as typeof import('../../shared/relay');
  if (!isRelayRoute(driver)) return false;
  const { defaultMcpMigrationService: migration } = require('../relay/mcp-migration') as typeof import('../relay/mcp-migration');
  if ((mode === 'plan' || mode === 'apply') && (flag === undefined || flag === '--replace-legacy')) {
    return print(await migration.configure(driver, mode, flag === '--replace-legacy'));
  }
  if (mode === 'remove' && flag === undefined) return print(await migration.configure(driver, mode));
  if (mode === 'rollback' && flag) {
    await migration.rollback(driver, flag);
    return print({ restored: true });
  }
  return false;
}

async function runHookConfig(options: string[]): Promise<void | false> {
  const [mode, provider, ...args] = options;
  const { defaultHookRegistry } = require('../hooks/registry') as typeof import('../hooks/registry');
  const adapter = provider ? defaultHookRegistry.find(provider) : undefined;
  if (!adapter) return false;
  let workspace: string | undefined;
  const index = args.indexOf('--workspace');
  if (index >= 0) {
    const directory = args[index + 1];
    if (!adapter.supportsWorkspace || !directory || directory.startsWith('--')) return false;
    workspace = directory;
    args.splice(index, 2);
  }
  const { defaultHookMigrationService } = require('../hooks/config') as typeof import('../hooks/config');
  if (mode === 'plan' || mode === 'apply') {
    if (args.length > 0 && (args.length !== 1 || args[0] !== '--replace-legacy')) return false;
    print(await defaultHookMigrationService.configure(adapter.provider, mode, args[0] === '--replace-legacy', workspace));
  } else if (mode === 'remove' && args.length === 0) {
    print(await defaultHookMigrationService.configure(adapter.provider, mode, false, workspace));
  } else if (mode === 'rollback' && args.length === 1 && args[0]) {
    await defaultHookMigrationService.rollback(adapter.provider, args[0], workspace);
    print({ restored: true });
  } else return false;
}
