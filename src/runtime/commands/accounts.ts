import type { DesktopRestartVault } from '../accounts/capabilities';
import type { AccountVaultRegistry } from '../accounts/registry';
import { PROVIDER_CATALOG } from '../../shared/providers';
import { RuntimeError } from '../files';
import { print } from './output';

function warn(message: string): void { process.stderr.write(`Warning: ${message}\n`); }

export function cliAccountVaults(): AccountVaultRegistry {
  const { createAccountVaultRegistry } = require('../accounts/registry') as typeof import('../accounts/registry');
  return createAccountVaultRegistry(undefined, warn);
}

export async function runAccounts(options: string[]): Promise<void | false> {
  const [action, provider, ...args] = options;
  if (action === 'diagnostics' && options.length === 1) {
    const { accountDiagnostics } = require('../accounts/diagnostics') as typeof import('../accounts/diagnostics');
    print(await accountDiagnostics({ vaults: cliAccountVaults() }));
    return;
  }
  if (!provider) return false;
  const registry = cliAccountVaults();
  const label = args[0] === '--label' && args.length === 2 && !args[1]?.startsWith('--') ? args[1] : undefined;
  const acceptsLabel = args.length === 0 || !!label;
  if (action === 'sign-in' && provider === 'codex' && acceptsLabel) {
    const vault = registry.capability(provider, 'credentialImport');
    if (!vault) return false;
    const { CodexAccountSignIn } = require('../accounts/codex-sign-in') as typeof import('../accounts/codex-sign-in');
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
    return;
  }
  if (action === 'import-legacy' && provider === 'codex' && args.length === 1 && args[0]) {
    const vault = registry.capability(provider, 'credentialImport');
    if (!vault) return false;
    const { importLegacyCodexAccounts } = require('../accounts/legacy-codex') as typeof import('../accounts/legacy-codex');
    print(await importLegacyCodexAccounts(args[0], vault));
    return;
  }
  const vault = registry.find(provider);
  if (!vault) return false;
  if (action === 'list' && args.length === 0) print(await vault.list());
  else if (action === 'import' && acceptsLabel) {
    print(await vault.importCurrent(label));
  } else if (action === 'switch' && args.length === 1 && args[0]) {
    const result = await vault.switchTo(args[0]);
    print(result);
    if (result.changed) await afterCodexCliSwitch(registry.capability(provider, 'desktopRestart'));
  } else if (action === 'backup' && (args.length === 0 || (args.length === 1 && args[0] === '--list'))) {
    const backups = registry.capability(provider, 'backup');
    if (args[0] === '--list') print(await backups?.listBackups() ?? []);
    else {
      if (!backups) throw new RuntimeError(`${PROVIDER_CATALOG[vault.provider].shortName} credentials are managed by its local hub.`);
      print(await backups.backupCurrent());
    }
  } else if (action === 'restore' && args.length === 1 && args[0]) {
    const backups = registry.capability(provider, 'backup');
    if (!backups) throw new RuntimeError(`${PROVIDER_CATALOG[vault.provider].shortName} credentials are managed by its local hub.`);
    const result = await backups.restoreBackup(args[0]);
    print(result);
    if (result.changed) await afterCodexCliSwitch(registry.capability(provider, 'desktopRestart'));
  } else return false;
}

async function afterCodexCliSwitch(vault: DesktopRestartVault | undefined): Promise<void> {
  if (!vault) return;
  try {
    const { CodexDesktopRestart, desktopRestartIssue } = require('../accounts/codex-desktop') as typeof import('../accounts/codex-desktop');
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
