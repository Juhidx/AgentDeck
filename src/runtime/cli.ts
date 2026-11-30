#!/usr/bin/env node
async function main(args: string[]): Promise<void> {
  const [command, ...options] = args;
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write([
      'Usage: agentdeck quotas [--refresh] | events | sessions | alerts | --version',
      '       agentdeck alerts settings [key=value ...]',
      '       agentdeck runtime <install|status>',
      '       agentdeck hooks <plan|apply> <codex|claude> [--replace-legacy]',
      '       agentdeck hooks remove <codex|claude>',
      '       agentdeck hooks rollback <codex|claude> <backup-id>',
    ].join('\n') + '\n');
    return;
  }

  if (command === '--version' && options.length === 0) {
    const { version } = require('../../package.json') as { version: string };
    process.stdout.write(`${version}\n`);
    return;
  }

  if (command === 'quotas' && (options.length === 0 || (options.length === 1 && options[0] === '--refresh'))) {
    const { sharedCodexQuotas } = require('./quota-cache') as typeof import('./quota-cache');
    print(await sharedCodexQuotas(options[0] === '--refresh'));
    return;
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
      return print(await updateAlertSettings(update));
    }
  }

  if (command === 'deliver-alert' && options.length === 1 && options[0]) {
    const { deliverDesktopAlert } = require('./alerts/desktop') as typeof import('./alerts/desktop');
    return deliverDesktopAlert(options[0]);
  }

  if (command === 'runtime' && options.length === 1) {
    const { installedRuntime, installRuntime } = require('./install') as typeof import('./install');
    if (options[0] === 'status') return print(await installedRuntime());
    if (options[0] === 'install') return print(await installRuntime(process.execPath));
  }

  if (command === 'hook' && options.length === 2) {
    const [provider, event] = options;
    if ((provider === 'codex' || provider === 'claude') && event) {
      const { dispatchHook } = require('./hooks/dispatch') as typeof import('./hooks/dispatch');
      await dispatchHook(provider, event);
    }
    return;
  }

  if (command === 'hooks' && await runHookConfig(options)) return;

  process.stderr.write('Unknown arguments. Run agentdeck --help for usage.\n');
  process.exitCode = 2;
}

async function runHookConfig(options: string[]): Promise<boolean> {
  const [mode, provider, ...args] = options;
  const { isHookProvider } = require('./hooks/events') as typeof import('./hooks/events');
  if (!isHookProvider(provider)) return false;
  const { configureHooks, rollbackHooks } = require('./hooks/config') as typeof import('./hooks/config');
  if (mode === 'plan' || mode === 'apply') {
    if (args.length > 0 && (args.length !== 1 || args[0] !== '--replace-legacy')) return false;
    print(await configureHooks(provider, mode, args[0] === '--replace-legacy'));
  } else if (mode === 'remove' && args.length === 0) {
    print(await configureHooks(provider, mode));
  } else if (mode === 'rollback' && args.length === 1 && args[0]) {
    await rollbackHooks(provider, args[0]);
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
