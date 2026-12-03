#!/usr/bin/env node
import type { FileAccountVault } from './accounts/vault';

async function main(args: string[]): Promise<void> {
  const [command, ...options] = args;
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write([
      'Usage: agentdeck quotas [codex|claude|copilot|antigravity] [--refresh]',
      '       agentdeck quotas <codex|claude|antigravity> <--account <id>|--all-accounts> [--refresh]',
      '       agentdeck events | sessions | alerts | --version',
      '       agentdeck claude-statusline [config]',
      '       agentdeck alerts settings [key=value ...]',
      '       agentdeck accounts list <codex|claude|antigravity>',
      '       agentdeck accounts diagnostics',
      '       agentdeck accounts sign-in codex [--label <label>]',
      '       agentdeck accounts import <codex|claude|antigravity> [--label <label>]',
      '       agentdeck accounts import-legacy codex <json-file>',
      '       agentdeck accounts switch <codex|claude> <account-id>',
      '       agentdeck accounts switch antigravity <account-id> (verify after sign-in)',
      '       agentdeck accounts backup <codex|claude> [--list]',
      '       agentdeck accounts restore <codex|claude> <backup-id>',
      '       agentdeck runtime <install|status>',
      '       agentdeck uninstall [--workspace <path>]',
      '       agentdeck hooks <plan|apply> <codex|claude|antigravity|cursor|kimi> [--replace-legacy]',
      '       agentdeck hooks remove <codex|claude|antigravity|cursor|kimi>',
      '       agentdeck hooks rollback <codex|claude|antigravity|cursor|kimi> <backup-id>',
      '       Antigravity and Cursor hook commands also accept --workspace <path>.',
    ].join('\n') + '\n');
    return;
  }

  if (command === '--version' && options.length === 0) {
    const { version } = require('../../package.json') as { version: string };
    process.stdout.write(`${version}\n`);
    return;
  }

  if (command === 'quotas') {
    const { createQuotaCollectorRegistry } = require('./quotas/registry') as typeof import('./quotas/registry');
    const registry = createQuotaCollectorRegistry();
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
  }

  if (command === 'claude-statusline') {
    const { runClaudeStatusline, claudeStatuslineConfig } = require('./claude-statusline') as typeof import('./claude-statusline');
    if (options.length === 0) return runClaudeStatusline();
    if (options.length === 1 && options[0] === 'config') return print(await claudeStatuslineConfig());
  }

  if (command === 'events' && options.length === 0) {
    const { recentEvents } = require('./event-store') as typeof import('./event-store');
    print(await recentEvents());
    return;
  }

  if (command === 'sessions' && options.length === 0) {
    const { readSessions } = require('./live') as typeof import('./live');
    return print(await readSessions());
  }

  if (command === 'alerts') {
    const { readAlerts, updateAlertSettings } = require('./alerts/store') as typeof import('./alerts/store');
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
      const { startQuotaResetWatcher } = require('./quota-reset-watcher') as typeof import('./quota-reset-watcher');
      await startQuotaResetWatcher().catch(() => undefined);
      return print(settings);
    }
  }

  if (command === 'deliver-alert' && options.length === 1 && options[0]) {
    const { deliverDesktopAlert } = require('./alerts/desktop') as typeof import('./alerts/desktop');
    return deliverDesktopAlert(options[0]);
  }

  if (command === 'watch-quota-resets' && options.length === 0) {
    const { watchQuotaResets } = require('./quota-reset-watcher') as typeof import('./quota-reset-watcher');
    return watchQuotaResets();
  }

  if (command === 'runtime' && options.length === 1) {
    const { installedRuntime, installRuntime } = require('./install') as typeof import('./install');
    if (options[0] === 'status') return print(await installedRuntime());
    if (options[0] === 'install') {
      const installation = await installRuntime(process.execPath);
      const { startQuotaResetWatcher } = require('./quota-reset-watcher') as typeof import('./quota-reset-watcher');
      await startQuotaResetWatcher().catch(() => undefined);
      return print(installation);
    }
  }

  if (command === 'hook' && options.length === 2) {
    const [provider, event] = options;
    const { isHookProvider } = require('./hooks/events') as typeof import('./hooks/events');
    if (isHookProvider(provider) && event) {
      const { dispatchHook } = require('./hooks/dispatch') as typeof import('./hooks/dispatch');
      await dispatchHook(provider, event);
    }
    return;
  }

  if (command === 'uninstall' && (options.length === 0 ||
      (options.length === 2 && options[0] === '--workspace' && options[1] && !options[1].startsWith('--')))) {
    const { removeInstalledHooks } = require('./hooks/config') as typeof import('./hooks/config');
    return print(await removeInstalledHooks(options[1] ? [options[1]] : []));
  }

  if (command === 'hooks' && await runHookConfig(options)) return;
  if (command === 'accounts' && await runAccounts(options)) return;

  process.stderr.write('Unknown arguments. Run agentdeck --help for usage.\n');
  process.exitCode = 2;
}

async function runAccounts(options: string[]): Promise<boolean> {
  const [action, provider, ...args] = options;
  if (action === 'diagnostics' && options.length === 1) {
    const { accountDiagnostics } = require('./accounts/diagnostics') as typeof import('./accounts/diagnostics');
    print(await accountDiagnostics());
    return true;
  }
  if (!provider) return false;
  const { createAccountVaultRegistry } = require('./accounts/registry') as typeof import('./accounts/registry');
  const warn = (message: string) => { process.stderr.write(`Warning: ${message}\n`); };
  const registry = createAccountVaultRegistry(undefined, warn);
  const label = args[0] === '--label' && args.length === 2 && !args[1]?.startsWith('--') ? args[1] : undefined;
  const acceptsLabel = args.length === 0 || !!label;
  if (action === 'sign-in' && provider === 'codex' && acceptsLabel) {
    const vault = registry.fileVault(provider);
    if (!vault) return false;
    const { CodexAccountSignIn } = require('./accounts/codex-sign-in') as typeof import('./accounts/codex-sign-in');
    const cancellation = new AbortController();
    const interrupt = () => { process.exitCode = 130; cancellation.abort(); };
    const terminate = () => { process.exitCode = 143; cancellation.abort(); };
    process.on('SIGINT', interrupt).on('SIGTERM', terminate);
    try {
      process.stderr.write('Complete Codex sign-in in your browser.\n');
      const result = await new CodexAccountSignIn(vault, undefined, undefined, warn).add(label, cancellation.signal);
      if (result) print(result);
    } finally {
      process.off('SIGINT', interrupt).off('SIGTERM', terminate);
    }
    return true;
  }
  if (action === 'import-legacy' && provider === 'codex' && args.length === 1 && args[0]) {
    const vault = registry.fileVault(provider);
    if (!vault) return false;
    const { importLegacyCodexAccounts } = require('./accounts/legacy-codex') as typeof import('./accounts/legacy-codex');
    print(await importLegacyCodexAccounts(args[0], vault));
    return true;
  }
  const vault = registry.find(provider);
  if (!vault) return false;
  if (action === 'list' && args.length === 0) print(await vault.list());
  else if (action === 'import' && acceptsLabel) {
    print(await vault.importCurrent(label));
  } else if (action === 'switch' && args.length === 1 && args[0]) {
    const result = await vault.switchTo(args[0]);
    print(result);
    if (result.changed && provider === 'codex') await afterCodexCliSwitch(registry.fileVault(provider));
  } else if (action === 'backup' && (args.length === 0 || (args.length === 1 && args[0] === '--list'))) {
    print(args[0] === '--list' ? await vault.listBackups() : await vault.backupCurrent());
  } else if (action === 'restore' && args.length === 1 && args[0]) {
    const result = await vault.restoreBackup(args[0]);
    print(result);
    if (result.changed && provider === 'codex') await afterCodexCliSwitch(registry.fileVault(provider));
  } else return false;
  return true;
}

async function afterCodexCliSwitch(vault: FileAccountVault | undefined): Promise<void> {
  if (!vault) return;
  try {
    const { CodexDesktopRestart, desktopRestartIssue } = require('./accounts/codex-desktop') as typeof import('./accounts/codex-desktop');
    const mode = await vault.desktopRestartMode();
    const issue = desktopRestartIssue(await new CodexDesktopRestart().afterSwitch(mode, async running => {
      if (running) process.stderr.write('Restart the Codex desktop app to use the current sign-in.\n');
      return false;
    }, async () => await vault.desktopRestartMode() === mode));
    if (issue) process.stderr.write(`Warning: ${issue}\n`);
  } catch {
    process.stderr.write('Warning: AgentDeck could not check Codex desktop restart settings after changing the sign-in.\n');
  }
}

async function runHookConfig(options: string[]): Promise<boolean> {
  const [mode, provider, ...args] = options;
  const { defaultHookRegistry } = require('./hooks/registry') as typeof import('./hooks/registry');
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
  const { configureHooks, rollbackHooks } = require('./hooks/config') as typeof import('./hooks/config');
  if (mode === 'plan' || mode === 'apply') {
    if (args.length > 0 && (args.length !== 1 || args[0] !== '--replace-legacy')) return false;
    print(await configureHooks(adapter.provider, mode, args[0] === '--replace-legacy', workspace));
  } else if (mode === 'remove' && args.length === 0) {
    print(await configureHooks(adapter.provider, mode, false, workspace));
  } else if (mode === 'rollback' && args.length === 1 && args[0]) {
    await rollbackHooks(adapter.provider, args[0], workspace);
    print({ restored: true });
  } else return false;
  return true;
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

void main(process.argv.slice(2)).catch(error => {
  const { RuntimeError, errorCodeSuffix } = require('./files') as typeof import('./files');
  const message = error instanceof RuntimeError ? error.message : `AgentDeck could not complete the command${errorCodeSuffix(error)}.`;
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
