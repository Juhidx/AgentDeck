import * as vscode from 'vscode';
import type { AccountVault } from '../runtime/accounts/capabilities';
import { desktopRestartIssue, type CodexDesktopRestart } from '../runtime/accounts/codex-desktop';
import { CodexAccountSignIn } from '../runtime/accounts/codex-sign-in';
import { accountLabel } from '../runtime/accounts/index-store';
import { importLegacyCodexAccounts } from '../runtime/accounts/legacy-codex';
import type { AccountVaultRegistry } from '../runtime/accounts/registry';
import { RuntimeError } from '../runtime/files';
import type { CodexBrowserLogin } from '../runtime/sources/codex-login';
import type { AccountSwitchResult, AutoSwitchSettings, FileAccountProvider, MultiAccountProvider } from '../shared/accounts';
import { PROVIDER_CATALOG } from '../shared/providers';
import { readClaudeUsageEnabled } from './settings';

export type AccountDialogs = Pick<typeof vscode.window, 'showInputBox' | 'showOpenDialog' | 'showQuickPick' | 'showInformationMessage' |
  'showWarningMessage' | 'showErrorMessage' | 'withProgress'>;

type AccountOnboardingAction = 'signIn' | 'signInAntigravity' | 'importLegacy';

interface AccountUiContext {
  vaults: AccountVaultRegistry;
  dialogs: AccountDialogs;
  signal: AbortSignal;
  refresh: () => Promise<void>;
  warn: (message: string) => void;
  desktopRestart: Pick<CodexDesktopRestart, 'afterSwitch'>;
  browserLogin?: Pick<CodexBrowserLogin, 'run'>;
}

export interface AccountUiAdapter {
  switchAccount(vault: AccountVault, accountId: string): Promise<AccountSwitchResult | undefined>;
  afterCredentialChange?(): void;
  policyUpdateBlock?(settings: AutoSwitchSettings): string | undefined;
  onboarding?: Partial<Record<AccountOnboardingAction, (vault: AccountVault) => Promise<void>>>;
}

class FileAccountUiAdapter implements AccountUiAdapter {
  constructor(protected readonly context: AccountUiContext, private readonly provider: FileAccountProvider) {}

  policyUpdateBlock(settings: AutoSwitchSettings): string | undefined {
    if (this.enablesAutomation(settings)) return autoSwitchBlock(this.provider);
  }

  protected enablesAutomation(settings: AutoSwitchSettings): boolean { return settings.enabled; }

  async switchAccount(vault: AccountVault, accountId: string): Promise<AccountSwitchResult> {
    const result = await vault.switchTo(accountId);
    const label = `${PROVIDER_CATALOG[vault.provider].shortName} · ${result.account.label}`;
    void this.context.dialogs.showInformationMessage(result.changed ? `Switched to ${label}.` : `${label} is already active.`);
    if (result.changed) this.afterCredentialChange?.();
    await this.context.refresh();
    return result;
  }

  afterCredentialChange?(): void;
}

class CodexAccountUiAdapter extends FileAccountUiAdapter {
  private desktopRestartSequence = 0;
  readonly onboarding = {
    signIn: () => this.signInToCodex(),
    importLegacy: () => this.importLegacy(),
  };

  constructor(context: AccountUiContext) { super(context, 'codex'); }

  protected override enablesAutomation(settings: AutoSwitchSettings): boolean {
    return settings.enabled || settings.codexBackgroundTokenRefresh === true;
  }

  override afterCredentialChange(): void {
    const sequence = ++this.desktopRestartSequence;
    void this.restartCodexDesktop(sequence).catch(() => {
      if (!this.context.signal.aborted) {
        this.context.warn('AgentDeck could not check Codex desktop restart settings after changing the sign-in.');
      }
    });
  }

  private async restartCodexDesktop(sequence: number): Promise<void> {
    const vault = requireAccountCapability(this.context.vaults.capability('codex', 'desktopRestart'));
    const mode = await vault.desktopRestartMode();
    const stillCurrent = async () => !this.context.signal.aborted && sequence === this.desktopRestartSequence &&
      await vault.desktopRestartMode() === mode;
    const confirm = async (desktopRunning: boolean) => {
      if (!desktopRunning && !vscode.extensions.getExtension('openai.chatgpt')?.isActive) return false;
      const action = desktopRunning ? 'Restart Desktop App' : 'Reload Window';
      const message = desktopRunning ? 'Restart the Codex desktop app to use the current sign-in.' :
        'Reload VS Code to reconnect the Codex extension to the current sign-in.';
      if (await this.context.dialogs.showInformationMessage(message, action) !== action || !(await stillCurrent())) return false;
      if (desktopRunning) return true;
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
      return false;
    };
    const issue = desktopRestartIssue(await this.context.desktopRestart.afterSwitch(mode, confirm, stillCurrent));
    if (issue && !this.context.signal.aborted) void this.context.dialogs.showWarningMessage(issue);
  }

  private async signInToCodex(): Promise<void> {
    const label = await this.context.dialogs.showInputBox({
      title: 'Add Codex Account',
      prompt: 'Enter an optional label, then sign in to ChatGPT in your browser.',
      validateInput: validateAccountLabel,
    });
    if (label === undefined || this.context.signal.aborted) return;
    const result = await this.context.dialogs.withProgress({
      location: vscode.ProgressLocation.Notification, title: 'Complete Codex sign-in in your browser', cancellable: true,
    }, async (_progress, cancellation) => {
      const controller = new AbortController();
      const cancel = () => { controller.abort(); };
      this.context.signal.addEventListener('abort', cancel, { once: true });
      const listener = cancellation.onCancellationRequested(cancel);
      if (cancellation.isCancellationRequested || this.context.signal.aborted) cancel();
      try {
        const vault = requireAccountCapability(this.context.vaults.capability('codex', 'credentialImport'));
        return await new CodexAccountSignIn(vault, undefined, this.context.browserLogin, this.context.warn)
          .add(label.trim() || undefined, controller.signal);
      } finally {
        listener.dispose();
        this.context.signal.removeEventListener('abort', cancel);
      }
    });
    if (!result || this.context.signal.aborted) return;
    if (result.status === 'already-saved') {
      void this.context.dialogs.showInformationMessage('This Codex account is already saved.');
      return;
    }
    void this.context.dialogs.showInformationMessage(`Saved Codex account “${result.account.label}”.`);
    await this.context.refresh();
  }

  private async importLegacy(): Promise<void> {
    const [file] = await this.context.dialogs.showOpenDialog({
      title: 'Import Codex Shared JSON or Sign-in Backup',
      openLabel: 'Import Codex Accounts',
      canSelectFiles: true,
      canSelectMany: false,
      filters: { JSON: ['json'] },
    }) ?? [];
    if (!file) return;
    if (file.scheme !== 'file') throw new RuntimeError('Select a Codex JSON file on this computer.');
    const vault = requireAccountCapability(this.context.vaults.capability('codex', 'credentialImport'));
    const { accounts, skippedDuplicates, skippedInvalid } = await importLegacyCodexAccounts(file.fsPath, vault);
    const count = accounts.length;
    const summary = `Imported ${count} Codex ${count === 1 ? 'account' : 'accounts'}.` +
      (skippedDuplicates ? ` Skipped ${skippedDuplicates} already saved.` : '') +
      (skippedInvalid ? ` Skipped ${skippedInvalid} invalid or unsupported entries.` : '');
    void this.context.dialogs.showInformationMessage(summary);
    if (count) await this.context.refresh();
  }
}

class AntigravityAccountUiAdapter implements AccountUiAdapter {
  readonly onboarding = { signInAntigravity: (vault: AccountVault) => this.signInToAntigravity(vault) };

  constructor(private readonly context: AccountUiContext) {}

  private async signInToAntigravity(vault: AccountVault): Promise<void> {
    const before = await vault.list();
    if (!(await this.guideAntigravitySignIn('Sign in with another Antigravity account',
      'Use the account menu in Antigravity to sign in. Keep Antigravity open and return here to verify the sign-in.'))) return;
    const account = await vault.importCurrent();
    await this.context.refresh();
    if (account.accountId === before.activeAccountId) throw new RuntimeError('Antigravity is still signed in to the previous account.');
    void this.context.dialogs.showInformationMessage(`Saved Antigravity account “${account.label}”.`);
  }

  async switchAccount(vault: AccountVault, accountId: string): Promise<AccountSwitchResult | undefined> {
    const target = (await vault.list()).accounts.find(account => account.accountId === accountId);
    if (!target) throw new RuntimeError('No saved Antigravity account matches that ID.');
    if (target.isActive) {
      void this.context.dialogs.showInformationMessage(`Antigravity · ${target.label} is already active.`);
      return { account: target, changed: false };
    }
    if (!(await this.guideAntigravitySignIn(`Switch to Antigravity account “${target.label}”`,
      'Select the matching Google account in Antigravity. Keep Antigravity open and return here to verify the switch.'))) return;
    await this.context.refresh();
    const { account } = await vault.switchTo(accountId);
    void this.context.dialogs.showInformationMessage(`Switched to Antigravity · ${account.label}.`);
    return { account, changed: true };
  }

  private async guideAntigravitySignIn(message: string, detail: string): Promise<boolean> {
    const confirm = 'Check Sign-in';
    const answer = await this.context.dialogs.showInformationMessage(message, { modal: true, detail }, confirm);
    return answer === confirm && !this.context.signal.aborted;
  }
}

export function accountUiAdapters(context: AccountUiContext): Readonly<Record<MultiAccountProvider, AccountUiAdapter>> {
  return {
    codex: new CodexAccountUiAdapter(context),
    claude: new FileAccountUiAdapter(context, 'claude'),
    antigravity: new AntigravityAccountUiAdapter(context),
  };
}

export function requireAccountCapability<T>(value: T | undefined): T {
  if (!value) throw new RuntimeError('That provider does not support this account operation.');
  return value;
}

type AccountSwitchGuards = Readonly<Partial<Record<MultiAccountProvider, () => string | undefined>>>;
const accountSwitchGuards: AccountSwitchGuards = {
  codex: () => codexAccountsManagerStatus() !== 'inactive'
    ? 'Disable Codex Accounts Manager before using AgentDeck auto-switch or token refresh.' : undefined,
  claude: () => !readClaudeUsageEnabled() ? 'Enable Claude Code usage-limit reads before using auto-switch.' : undefined,
};

export function autoSwitchBlock(provider: MultiAccountProvider): string | undefined {
  return accountSwitchGuards[provider]?.();
}

export function codexAccountsManagerStatus(): 'active' | 'enabled' | 'inactive' {
  const extension = vscode.extensions.getExtension('wannanbigpig.codex-accounts-manager');
  if (extension?.isActive) return 'active';
  return extension ? 'enabled' : 'inactive';
}

export function validateAccountLabel(label: string): string | undefined {
  if (!label.trim()) return;
  try {
    accountLabel(label);
  } catch (error) {
    if (error instanceof RuntimeError) return error.message;
    throw error;
  }
}
