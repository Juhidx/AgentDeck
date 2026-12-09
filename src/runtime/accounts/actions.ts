import type { AccountSummary, MultiAccountProvider } from '../../shared/accounts';
import type { AccountVaultRegistry } from './registry';
import type { DesktopRestartVault } from './capabilities';

type SignInResult = { status: 'saved'; account: AccountSummary } | { status: 'already-saved' };

interface LegacyImportResult {
  accounts: AccountSummary[];
  skippedDuplicates: number;
  skippedInvalid: number;
}

export interface AccountActions {
  provider: MultiAccountProvider;
  signIn?: (label: string | undefined, signal: AbortSignal) => Promise<SignInResult | undefined>;
  importLegacy?: (path: string) => Promise<LegacyImportResult>;
  afterSwitch?: () => Promise<void>;
}

export class AccountActionRegistry {
  private readonly actions = new Map<string, AccountActions>();

  constructor(actions: readonly AccountActions[]) {
    for (const entry of actions) this.actions.set(entry.provider, entry);
  }

  find(provider: string): AccountActions | undefined {
    return this.actions.get(provider);
  }
}

export function createAccountActionRegistry(vaults: AccountVaultRegistry, prompt: (message: string) => void,
  warn: (message: string) => void): AccountActionRegistry {
  const credentials = vaults.capability('codex', 'credentialImport');
  const desktop = vaults.capability('codex', 'desktopRestart');
  return new AccountActionRegistry([{
    provider: 'codex',
    ...(credentials && {
      signIn: (label, signal) => {
        const { CodexAccountSignIn } = require('./codex-sign-in') as typeof import('./codex-sign-in');
        return new CodexAccountSignIn(credentials, undefined, undefined, warn).add(label, signal);
      },
      importLegacy: path => {
        const { importLegacyCodexAccounts } = require('./legacy-codex') as typeof import('./legacy-codex');
        return importLegacyCodexAccounts(path, credentials);
      },
    }),
    ...(desktop && { afterSwitch: () => afterCodexSwitch(desktop, prompt, warn) }),
  }]);
}

async function afterCodexSwitch(vault: DesktopRestartVault, prompt: (message: string) => void,
  warn: (message: string) => void): Promise<void> {
  try {
    const { CodexDesktopRestart, desktopRestartIssue } = require('./codex-desktop') as typeof import('./codex-desktop');
    const mode = await vault.desktopRestartMode();
    const issue = desktopRestartIssue(await new CodexDesktopRestart().afterSwitch(mode, async running => {
      if (running) prompt('Restart the Codex desktop app to use the current sign-in.');
      return false;
    }, async () => await vault.desktopRestartMode() === mode));
    if (issue) warn(issue);
  } catch {
    warn('AgentDeck could not check Codex desktop restart settings after changing the sign-in.');
  }
}
