import * as vscode from 'vscode';
import { readAutoSwitchSettings } from '../runtime/accounts/auto-switch-policy';
import { isAccountBackupId } from '../runtime/accounts/backup-store';
import { CodexAccountSignIn } from '../runtime/accounts/codex-sign-in';
import { accountLabel, isSavedAccountId } from '../runtime/accounts/index-store';
import { importLegacyCodexAccounts } from '../runtime/accounts/legacy-codex';
import { AccountVaultRegistry } from '../runtime/accounts/registry';
import { AccountVault } from '../runtime/accounts/vault';
import { object, RuntimeError } from '../runtime/files';
import { AccountPanelMessage, AccountPanelRequest, AccountSwitchRequest, AccountSwitchResult,
  FileAccountProvider, fileAccountProviders } from '../shared/accounts';
import { quotaProviderNames } from '../shared/quotas';

type AccountDialogs = Pick<typeof vscode.window, 'showInputBox' | 'showOpenDialog' | 'showQuickPick' | 'showInformationMessage' |
  'showWarningMessage' | 'showErrorMessage' | 'withProgress'>;

export class AccountManager implements vscode.Disposable {
  private busy = false;
  private readonly lifetime = new AbortController();

  constructor(
    private readonly vaults: AccountVaultRegistry,
    private readonly refreshQuotas: () => Promise<void>,
    private readonly publish: (message: AccountPanelMessage) => void,
    private readonly dialogs: AccountDialogs = vscode.window,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  dispose(): void {
    this.lifetime.abort();
  }

  isBusy(): boolean {
    return this.busy;
  }

  async handle(input: unknown): Promise<void> {
    const request = readPanelRequest(input);
    if (!request) return;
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
      const name = quotaProviderNames[request.provider];
      if (request.type === 'accounts:patchPolicy') {
        const blocked = request.settings.enabled && autoSwitchBlock(request.provider);
        if (blocked) throw new RuntimeError(blocked);
        await vault.updateAutoSwitchSettings(request.settings);
        void this.dialogs.showInformationMessage(`Saved ${name} auto-switch settings.`);
        return;
      }
      switch (request.action) {
        case 'signIn':
          await this.signInToCodex();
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
          const { accounts, skippedDuplicates, skippedInvalid } = await importLegacyCodexAccounts(file.fsPath, vault);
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
          await vault.setAutoSwitchLock(request.action === 'lock');
          break;
      }
    });
  }

  switchAccount(input?: unknown): Promise<AccountSwitchResult | undefined> {
    return this.perform('switch accounts', async () => {
      const target = input === undefined ? await this.chooseAccount() : readSwitchRequest(input);
      if (!target) return;
      const { provider, accountId } = target;
      const result = await this.vault(provider).switchTo(accountId);
      const label = `${quotaProviderNames[provider]} · ${result.account.label}`;
      void this.dialogs.showInformationMessage(result.changed ? `Switched to ${label}.` : `${label} is already active.`);
      await this.refreshAfterChange();
      return result;
    });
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
        return await new CodexAccountSignIn(this.vault('codex'), undefined, undefined, this.warn)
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

  private async readDetails(provider: FileAccountProvider, requestId: string): Promise<void> {
    const identified = { type: 'accounts:details' as const, provider, requestId };
    try {
      const vault = this.vault(provider);
      const [state, backups] = await Promise.all([vault.list(), vault.listBackups()]);
      const block = autoSwitchBlock(provider);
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
    await this.refreshAfterChange();
  }

  private async refreshAfterChange(): Promise<void> {
    try {
      await this.refreshQuotas();
    } catch {
      void this.dialogs.showWarningMessage('AgentDeck could not refresh the quota cards. Use Refresh All to try again.');
    }
  }

  private vault(provider: FileAccountProvider) {
    const vault = this.vaults.fileVault(provider);
    if (!vault) throw new RuntimeError('That provider does not support managing saved accounts.');
    return vault;
  }

  private async chooseAccount(): Promise<AccountSwitchRequest | undefined> {
    const readings = await Promise.allSettled(fileAccountProviders.map(async provider => {
      const state = await this.vaults.find(provider)?.list();
      return (state?.accounts ?? []).filter(account => !account.isActive).map(account => ({
        label: account.label,
        description: quotaProviderNames[provider],
        target: { provider, accountId: account.accountId },
      }));
    }));
    const choices = readings.flatMap(reading => reading.status === 'fulfilled' ? reading.value : []);
    const incomplete = readings.some(reading => reading.status === 'rejected');
    if (!choices.length) {
      if (incomplete) throw new RuntimeError('The saved account list could not be read.');
      void this.dialogs.showInformationMessage('No alternate Codex or Claude Code account is saved.');
      return;
    }
    if (incomplete) void this.dialogs.showWarningMessage('AgentDeck could only read part of the saved account list.');
    return (await this.dialogs.showQuickPick(choices, {
      title: 'Switch Provider Account',
      placeHolder: 'Choose a saved Codex or Claude Code account',
      matchOnDescription: true,
    }))?.target;
  }
}

function readSwitchRequest(input: unknown): AccountSwitchRequest {
  const value = object(input);
  const provider = fileAccountProviders.find(candidate => candidate === value?.provider);
  if (!provider || !isSavedAccountId(value?.accountId)) {
    throw new RuntimeError('Select a saved Codex or Claude Code account.');
  }
  return { provider, accountId: value.accountId };
}

function readPanelRequest(input: unknown): AccountPanelRequest | undefined {
  const value = object(input);
  const provider = fileAccountProviders.find(candidate => candidate === value?.provider);
  if (!value || !provider) return;
  if (value.type === 'accounts:read' && typeof value.requestId === 'string' && /^[a-f\d-]{36}$/.test(value.requestId)) {
    return { type: value.type, provider, requestId: value.requestId };
  }
  if (value.type === 'accounts:patchPolicy') {
    const settings = readAutoSwitchSettings(value.settings);
    if (settings) return { type: value.type, provider, settings };
  }
  if (value.type !== 'accounts:action') return;
  const { action } = value;
  if (action === 'switch' && isSavedAccountId(value.accountId)) return { type: value.type, action, provider, accountId: value.accountId };
  if (action === 'restore' && isAccountBackupId(value.backupId)) return { type: value.type, action, provider, backupId: value.backupId };
  if ((action === 'signIn' || action === 'importLegacy') && provider === 'codex') return { type: value.type, action, provider };
  if (action === 'importCurrent' || action === 'backup' || action === 'lock' || action === 'unlock') {
    return { type: value.type, action, provider };
  }
}

export function autoSwitchBlock(provider: FileAccountProvider): string | undefined {
  if (provider === 'codex' && vscode.extensions.getExtension('wannanbigpig.codex-accounts-manager')?.isActive) {
    return 'Disable Codex Accounts Manager before using AgentDeck auto-switch.';
  }
  if (provider === 'claude' && !claudeUsageEnabled()) {
    return 'Enable Claude Code usage-limit reads before using auto-switch.';
  }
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
