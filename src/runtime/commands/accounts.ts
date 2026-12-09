import { createAccountActionRegistry, type AccountActionRegistry } from '../accounts/actions';
import type { AccountVaultRegistry } from '../accounts/registry';
import { PROVIDER_CATALOG } from '../../shared/providers';
import { RuntimeError } from '../files';
import { print } from './output';

function warn(message: string): void { process.stderr.write(`Warning: ${message}\n`); }
function prompt(message: string): void { process.stderr.write(`${message}\n`); }

export function cliAccountVaults(): AccountVaultRegistry {
  const { createAccountVaultRegistry } = require('../accounts/registry') as typeof import('../accounts/registry');
  return createAccountVaultRegistry(undefined, warn);
}

export async function runAccounts(options: string[], vaults?: AccountVaultRegistry,
  actions?: AccountActionRegistry): Promise<void | false> {
  const [action, provider, ...args] = options;
  if (action === 'diagnostics' && options.length === 1) {
    const { accountDiagnostics } = require('../accounts/diagnostics') as typeof import('../accounts/diagnostics');
    print(await accountDiagnostics({ vaults: vaults ?? cliAccountVaults() }));
    return;
  }
  if (!provider) return false;
  const registry = vaults ?? cliAccountVaults();
  const vault = registry.find(provider);
  if (!vault) return false;
  const providerActions = (actions ?? createAccountActionRegistry(registry, prompt, warn)).find(provider);
  const label = args[0] === '--label' && args.length === 2 && !args[1]?.startsWith('--') ? args[1] : undefined;
  const acceptsLabel = args.length === 0 || !!label;
  if (action === 'sign-in' && providerActions?.signIn && acceptsLabel) {
    const cancellation = new AbortController();
    const interrupt = () => { process.exitCode = 130; cancellation.abort(); };
    const terminate = () => { process.exitCode = 143; cancellation.abort(); };
    process.on('SIGINT', interrupt).on('SIGTERM', terminate);
    try {
      prompt(`Complete ${PROVIDER_CATALOG[vault.provider].shortName} sign-in in your browser.`);
      const result = await providerActions.signIn(label, cancellation.signal);
      if (result) print(result);
    } finally {
      process.off('SIGINT', interrupt).off('SIGTERM', terminate);
    }
    return;
  }
  if (action === 'import-legacy' && providerActions?.importLegacy && args.length === 1 && args[0]) {
    print(await providerActions.importLegacy(args[0]));
    return;
  }
  if (action === 'list' && args.length === 0) print(await vault.list());
  else if (action === 'import' && acceptsLabel) {
    print(await vault.importCurrent(label));
  } else if (action === 'switch' && args.length === 1 && args[0]) {
    const result = await vault.switchTo(args[0]);
    print(result);
    if (result.changed) await providerActions?.afterSwitch?.();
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
    if (result.changed) await providerActions?.afterSwitch?.();
  } else return false;
}
