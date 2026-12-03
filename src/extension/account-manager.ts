import * as vscode from 'vscode';
import { readAutoSwitchSettings } from '../runtime/accounts/auto-switch-policy';
import { isAccountBackupId } from '../runtime/accounts/backup-store';
import { CodexDesktopRestart, desktopRestartIssue } from '../runtime/accounts/codex-desktop';
import { CodexAccountSignIn } from '../runtime/accounts/codex-sign-in';
import { accountLabel, isSavedAccountId } from '../runtime/accounts/index-store';
import { importLegacyCodexAccounts } from '../runtime/accounts/legacy-codex';
import { AccountVaultRegistry } from '../runtime/accounts/registry';
import { AccountVault } from '../runtime/accounts/vault';
import { object, RuntimeError } from '../runtime/files';
import { AccountPanelMessage, AccountPanelRequest, AccountSwitchRequest, AccountSwitchResult,
  FileAccountProvider, MultiAccountProvider, multiAccountProviders } from '../shared/accounts';
import { PROVIDER_CATALOG } from '../shared/providers';

type AccountDialogs = Pick<typeof vscode.window, 'showInputBox' | 'showOpenDialog' | 'showQuickPick' | 'showInformationMessage' |
  'showWarningMessage' | 'showErrorMessage' | 'withProgress'>;

export class AccountManager implements vscode.Disposable {
  private busy = false;
  private desktopRestartSequence = 0;
  private readonly lifetime = new AbortController();

  constructor(
    private readonly vaults: AccountVaultRegistry,
    private readonly refreshQuotas: () => Promise<void>,
    private readonly publish: (message: AccountPanelMessage) => void,
    private readonly dialogs: AccountDialogs = vscode.window,
    private readonly warn: (message: string) => void = () => undefined,
    private readonly desktopRestart = new CodexDesktopRestart(),
  ) {}

  dispose(): void {
    this.lifetime.abort();
  }

  isBusy(): boolean {
    return this.busy;
  }

  async handle(input: unknown): Promise<void> {
    const request = readPanelRequest(input);
    if (!request) {
      this.publish({ type: 'accounts:busy', busy: this.busy });
      return;
    }
    if (request.type === 'accounts:read') {
      await this.readDetails(request.provider, request.requestId);
      return;
    }
    if (request.type === 'accounts:action' && request.action === 'switch') {
      await this.switchAccount(request);
      return;
    }
    await this.perform('complete the account action', async () => {
      const vault = this.vault(request.provider);
      const name = PROVIDER_CATALOG[request.provider].shortName;
      if (request.type === 'accounts:patchPolicy') {
        const blocked = (request.settings.enabled || request.settings.codexBackgroundTokenRefresh) && autoSwitchBlock(request.provider);
        if (blocked) throw new RuntimeError(blocked);
        await this.fileVault(request.provider).updateAutoSwitchSettings(request.settings);
        this.publish({ type: 'accounts:policySaved', provider: request.provider });
        void this.dialogs.showInformationMessage(`Saved ${name} account settings.`);
        return;
      }
      switch (request.action) {
        case 'signIn':
          await this.signInToCodex();
          break;
        case 'signInAntigravity':
          await this.signInToAntigravity(vault);
          break;
        case 'importCurrent': {
          const label = await this.dialogs.showInputBox({
            title: `Import Current ${name} Account`,
            prompt: 'Enter a label for this account or leave it empty to use the default.',
            validateInput: validateAccountLabel,
          });
          if (label === undefined) return;
          const account = await vault.importCurrent(label.trim() || undefined);
          void this.dialogs.showInformationMessage(`Saved ${name} account “${account.label}”.`);
          await this.refreshAfterChange();
          break;
        }
        case 'backup':
          await vault.backupCurrent();
          void this.dialogs.showInformationMessage(`Backed up the current ${name} sign-in.`);
          break;
        case 'importLegacy': {
          const [file] = await this.dialogs.showOpenDialog({
            title: 'Import Codex Shared JSON or Sign-in Backup',
            openLabel: 'Import Codex Accounts',
            canSelectFiles: true,
            canSelectMany: false,
            filters: { JSON: ['json'] },
          }) ?? [];
          if (!file) return;
          if (file.scheme !== 'file') throw new RuntimeError('Select a Codex JSON file on this computer.');
          const { accounts, skippedDuplicates, skippedInvalid } = await importLegacyCodexAccounts(file.fsPath, this.fileVault('codex'));
          const count = accounts.length;
          const summary = `Imported ${count} Codex ${count === 1 ? 'account' : 'accounts'}.` +
            (skippedDuplicates ? ` Skipped ${skippedDuplicates} already saved.` : '') +
            (skippedInvalid ? ` Skipped ${skippedInvalid} invalid or unsupported entries.` : '');
          void this.dialogs.showInformationMessage(summary);
          if (count) await this.refreshAfterChange();
          break;
        }
        case 'restore':
          await this.restore(vault, name, request.backupId);
          break;
        case 'lock':
        case 'unlock':
          await this.fileVault(request.provider).setAutoSwitchLock(request.action === 'lock');
          break;
      }
    });
  }

  switchAccount(input?: unknown): Promise<AccountSwitchResult | undefined> {
    return this.perform('switch accounts', async () => {
      const target = input === undefined ? await this.chooseAccount() : readSwitchRequest(input);
      if (!target) return;
      const { provider, accountId } = target;
      const vault = this.vault(provider);
      if (provider === 'antigravity') return this.switchAntigravity(vault, accountId);
      const result = await vault.switchTo(accountId);
      const label = `${PROVIDER_CATALOG[provider].shortName} · ${result.account.label}`;
      void this.dialogs.showInformationMessage(result.changed ? `Switched to ${label}.` : `${label} is already active.`);
      if (provider === 'codex' && result.changed) this.afterCodexChange();
      await this.refreshAfterChange();
      return result;
    });
  }

  afterCodexChange(): void {
    const sequence = ++this.desktopRestartSequence;
    void this.restartCodexDesktop(sequence).catch(() => {
      if (!this.lifetime.signal.aborted) {
        this.warn('AgentDeck could not check Codex desktop restart settings after changing the sign-in.');
      }
    });
  }

  private async restartCodexDesktop(sequence: number): Promise<void> {
    const vault = this.fileVault('codex');
    const mode = await vault.desktopRestartMode();
    const stillCurrent = async () => !this.lifetime.signal.aborted && sequence === this.desktopRestartSequence &&
      await vault.desktopRestartMode() === mode;
    const confirm = async (desktopRunning: boolean) => {
      if (!desktopRunning && !vscode.extensions.getExtension('openai.chatgpt')?.isActive) return false;
      const action = desktopRunning ? 'Restart Desktop App' : 'Reload Window';
      const message = desktopRunning ? 'Restart the Codex desktop app to use the current sign-in.' :
        'Reload VS Code to reconnect the Codex extension to the current sign-in.';
      if (await this.dialogs.showInformationMessage(message, action) !== action || !(await stillCurrent())) return false;
      if (desktopRunning) return true;
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
      return false;
    };
    const issue = desktopRestartIssue(await this.desktopRestart.afterSwitch(mode, confirm, stillCurrent));
    if (issue && !this.lifetime.signal.aborted) void this.dialogs.showWarningMessage(issue);
  }

  private async perform<T>(failure: string, operation: () => Promise<T>): Promise<T | undefined> {
    if (this.busy || this.lifetime.signal.aborted) return;
    this.busy = true;
    this.publish({ type: 'accounts:busy', busy: true });
    try {
      return await operation();
    } catch (error) {
      const details = error instanceof RuntimeError ? ` ${error.message}` : '';
      if (!this.lifetime.signal.aborted) void this.dialogs.showErrorMessage(`AgentDeck could not ${failure}.${details}`);
      return undefined;
    } finally {
      this.busy = false;
      this.publish({ type: 'accounts:busy', busy: false });
    }
  }

  private async signInToCodex(): Promise<void> {
    const label = await this.dialogs.showInputBox({
      title: 'Add Codex Account',
      prompt: 'Enter an optional label, then sign in to ChatGPT in your browser.',
      validateInput: validateAccountLabel,
    });
    if (label === undefined || this.lifetime.signal.aborted) return;
    const result = await this.dialogs.withProgress({
      location: vscode.ProgressLocation.Notification, title: 'Complete Codex sign-in in your browser', cancellable: true,
    }, async (_progress, cancellation) => {
      const controller = new AbortController();
      const cancel = () => { controller.abort(); };
      this.lifetime.signal.addEventListener('abort', cancel, { once: true });
      const listener = cancellation.onCancellationRequested(cancel);
      if (cancellation.isCancellationRequested || this.lifetime.signal.aborted) cancel();
      try {
        return await new CodexAccountSignIn(this.fileVault('codex'), undefined, undefined, this.warn)
          .add(label.trim() || undefined, controller.signal);
      } finally {
        listener.dispose();
        this.lifetime.signal.removeEventListener('abort', cancel);
      }
    });
    if (!result || this.lifetime.signal.aborted) return;
    if (result.status === 'already-saved') {
      void this.dialogs.showInformationMessage('This Codex account is already saved.');
      return;
    }
    void this.dialogs.showInformationMessage(`Saved Codex account “${result.account.label}”.`);
    await this.refreshAfterChange();
  }

  private async signInToAntigravity(vault: AccountVault): Promise<void> {
    const before = await vault.list();
    if (!(await this.guideAntigravitySignIn('Sign in with another Antigravity account',
      'Use the account menu in Antigravity to sign in. Keep Antigravity open and return here to verify the sign-in.'))) return;
    const account = await vault.importCurrent();
    await this.refreshAfterChange();
    if (account.accountId === before.activeAccountId) throw new RuntimeError('Antigravity is still signed in to the previous account.');
    void this.dialogs.showInformationMessage(`Saved Antigravity account “${account.label}”.`);
  }

  private async switchAntigravity(vault: AccountVault, accountId: string): Promise<AccountSwitchResult | undefined> {
    const target = (await vault.list()).accounts.find(account => account.accountId === accountId);
    if (!target) throw new RuntimeError('No saved Antigravity account matches that ID.');
    if (target.isActive) {
      void this.dialogs.showInformationMessage(`Antigravity · ${target.label} is already active.`);
      return { account: target, changed: false };
    }
    if (!(await this.guideAntigravitySignIn(`Switch to Antigravity account “${target.label}”`,
      'Select the matching Google account in Antigravity. Keep Antigravity open and return here to verify the switch.'))) return;
    await this.refreshAfterChange();
    const { account } = await vault.switchTo(accountId);
    void this.dialogs.showInformationMessage(`Switched to Antigravity · ${account.label}.`);
    return { account, changed: true };
  }

  private async guideAntigravitySignIn(message: string, detail: string): Promise<boolean> {
    const confirm = 'Check Sign-in';
    const answer = await this.dialogs.showInformationMessage(message, { modal: true, detail }, confirm);
    return answer === confirm && !this.lifetime.signal.aborted;
  }

  private async readDetails(provider: MultiAccountProvider, requestId: string): Promise<void> {
    const identified = { type: 'accounts:details' as const, provider, requestId };
    try {
      const vault = this.vault(provider);
      const [state, backups] = await Promise.all([vault.list(), vault.listBackups()]);
      const block = provider === 'antigravity' ? undefined : autoSwitchBlock(provider);
      this.publish({
        ...identified, status: 'available', accounts: state.accounts, backups, policy: state.policy,
        ...(state.lockUntil && { lockUntil: state.lockUntil }), ...(block && { autoSwitchBlock: block }),
      });
    } catch {
      this.publish({ ...identified, status: 'unavailable' });
    }
  }

  private async restore(vault: AccountVault, name: string, backupId: string): Promise<void> {
    const backup = (await vault.listBackups()).find(candidate => candidate.backupId === backupId);
    if (!backup) throw new RuntimeError('That backup is no longer available.');
    const choice = 'Restore';
    const time = new Date(backup.createdAt).toLocaleString();
    const confirmed = await this.dialogs.showWarningMessage(
      `Restore the ${name} sign-in from ${time} (${backup.backupId.slice(-6)})?`,
      { modal: true, detail: 'AgentDeck will back up the current sign-in before replacing it.' },
      choice,
    );
    if (confirmed !== choice) return;
    const result = await vault.restoreBackup(backupId);
    void this.dialogs.showInformationMessage(result.changed ? `Restored the ${name} sign-in.` : `This ${name} sign-in is already active.`);
    if (result.changed && vault.provider === 'codex') this.afterCodexChange();
    await this.refreshAfterChange();
  }

  private async refreshAfterChange(): Promise<void> {
    try {
      await this.refreshQuotas();
    } catch {
      void this.dialogs.showWarningMessage('AgentDeck could not refresh the quota cards. Use Refresh All to try again.');
    }
  }

  private vault(provider: MultiAccountProvider): AccountVault {
    const vault = this.vaults.find(provider);
    if (!vault) throw new RuntimeError('That provider does not support managing saved accounts.');
    return vault;
  }

  private fileVault(provider: FileAccountProvider) {
    const vault = this.vaults.fileVault(provider);
    if (!vault) throw new RuntimeError('That provider does not support managing credential files.');
    return vault;
  }

  private async chooseAccount(): Promise<AccountSwitchRequest | undefined> {
    const readings = await Promise.allSettled(multiAccountProviders.map(async provider => {
      const state = await this.vaults.find(provider)?.list();
      return (state?.accounts ?? []).filter(account => !account.isActive).map(account => ({
        label: account.label,
        description: PROVIDER_CATALOG[provider].shortName,
        target: { provider, accountId: account.accountId },
      }));
    }));
    const choices = readings.flatMap(reading => reading.status === 'fulfilled' ? reading.value : []);
    const incomplete = readings.some(reading => reading.status === 'rejected');
    if (!choices.length) {
      if (incomplete) throw new RuntimeError('The saved account list could not be read.');
      void this.dialogs.showInformationMessage('No alternate account is saved.');
      return;
    }
    if (incomplete) void this.dialogs.showWarningMessage('AgentDeck could only read part of the saved account list.');
    return (await this.dialogs.showQuickPick(choices, {
      title: 'Switch Provider Account',
      placeHolder: 'Choose a saved account',
      matchOnDescription: true,
    }))?.target;
  }
}

function readSwitchRequest(input: unknown): AccountSwitchRequest {
  const value = object(input);
  const provider = multiAccountProviders.find(candidate => candidate === value?.provider);
  if (!provider || !isSavedAccountId(value?.accountId)) {
    throw new RuntimeError('Select a saved provider account.');
  }
  return { provider, accountId: value.accountId };
}

function readPanelRequest(input: unknown): AccountPanelRequest | undefined {
  const value = object(input);
  const provider = multiAccountProviders.find(candidate => candidate === value?.provider);
  if (!value || !provider) return;
  if (value.type === 'accounts:read' && typeof value.requestId === 'string' && /^[a-f\d-]{36}$/.test(value.requestId)) {
    return { type: value.type, provider, requestId: value.requestId };
  }
  if (value.type === 'accounts:patchPolicy' && provider !== 'antigravity') {
    const settings = readAutoSwitchSettings(value.settings);
    if (settings && (provider === 'codex' ||
        (settings.codexDesktopRestart === undefined && settings.codexBackgroundTokenRefresh === undefined))) {
      return { type: value.type, provider, settings };
    }
  }
  if (value.type !== 'accounts:action') return;
  const { action } = value;
  if (action === 'switch' && isSavedAccountId(value.accountId)) return { type: value.type, action, provider, accountId: value.accountId };
  if (action === 'importCurrent') return { type: value.type, action, provider };
  if (provider === 'antigravity') {
    if (action === 'signInAntigravity') return { type: value.type, action, provider };
    return;
  }
  if (action === 'restore' && isAccountBackupId(value.backupId)) return { type: value.type, action, provider, backupId: value.backupId };
  if ((action === 'signIn' || action === 'importLegacy') && provider === 'codex') return { type: value.type, action, provider };
  if (action === 'backup' || action === 'lock' || action === 'unlock') {
    return { type: value.type, action, provider };
  }
}

export function autoSwitchBlock(provider: FileAccountProvider): string | undefined {
  if (provider === 'codex' && codexAccountsManagerStatus() !== 'inactive') {
    return 'Disable Codex Accounts Manager before using AgentDeck auto-switch or token refresh.';
  }
  if (provider === 'claude' && !claudeUsageEnabled()) {
    return 'Enable Claude Code usage-limit reads before using auto-switch.';
  }
}

export function codexAccountsManagerStatus(): 'active' | 'enabled' | 'inactive' {
  const extension = vscode.extensions.getExtension('wannanbigpig.codex-accounts-manager');
  if (extension?.isActive) return 'active';
  return extension ? 'enabled' : 'inactive';
}

export function claudeUsageEnabled(): boolean {
  return vscode.workspace.getConfiguration('agentDeck.claudeCode').get('fetchUsageLimits', false);
}

function validateAccountLabel(label: string): string | undefined {
  if (!label.trim()) return;
  try {
    accountLabel(label);
  } catch (error) {
    if (error instanceof RuntimeError) return error.message;
    throw error;
  }
}
