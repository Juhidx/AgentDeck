import * as vscode from 'vscode';
import type { AccountVault, BackupCapableVault } from '../runtime/accounts/capabilities';
import { CodexDesktopRestart } from '../runtime/accounts/codex-desktop';
import { AccountVaultRegistry } from '../runtime/accounts/registry';
import { object, RuntimeError } from '../runtime/files';
import type { CodexBrowserLogin } from '../runtime/sources/codex-login';
import {
  AccountSwitchRequest, AccountSwitchResult, isSavedAccountId, MultiAccountProvider, multiAccountProviders,
} from '../shared/accounts';
import { PROVIDER_CATALOG } from '../shared/providers';
import { AccountPanelMessage, parseAccountPanelRequest } from '../shared/rpc';
import { AccountDialogs, AccountUiAdapter, accountUiAdapters, autoSwitchBlock, requireAccountCapability,
  validateAccountLabel } from './account-ui-adapters';
import { errorFeedback } from './ui-feedback';

export class AccountManager implements vscode.Disposable {
  private busy = false;
  private readonly adapters: Readonly<Record<MultiAccountProvider, AccountUiAdapter>>;
  private readonly lifetime = new AbortController();

  constructor(
    private readonly vaults: AccountVaultRegistry,
    private readonly refreshQuotas: () => Promise<void>,
    private readonly publish: (message: AccountPanelMessage) => void,
    private readonly dialogs: AccountDialogs = vscode.window,
    warn: (message: string) => void = () => undefined,
    desktopRestart: Pick<CodexDesktopRestart, 'afterSwitch'> = new CodexDesktopRestart(),
    browserLogin?: Pick<CodexBrowserLogin, 'run'>,
  ) {
    this.adapters = accountUiAdapters({
      vaults, dialogs, signal: this.lifetime.signal, refresh: () => this.refreshAfterChange(), warn, desktopRestart,
      ...(browserLogin && { browserLogin }),
    });
  }

  dispose(): void {
    this.lifetime.abort();
  }

  isBusy(): boolean {
    return this.busy;
  }

  async handle(input: unknown): Promise<void> {
    const request = parseAccountPanelRequest(input);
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
        const blocked = this.adapters[request.provider].policyUpdateBlock?.(request.settings);
        if (blocked) throw new RuntimeError(blocked);
        const policyVault = requireAccountCapability(this.vaults.capability(request.provider, 'autoSwitch'));
        await policyVault.updateAutoSwitchSettings(request.settings);
        this.publish({ type: 'accounts:policySaved', provider: request.provider });
        void this.dialogs.showInformationMessage(`Saved ${name} account settings.`);
        return;
      }
      switch (request.action) {
        case 'signIn':
        case 'signInAntigravity':
        case 'importLegacy':
          await requireAccountCapability(this.adapters[request.provider].onboarding?.[request.action])(vault);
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
        case 'rename': {
          const current = (await vault.list()).accounts.find(account => account.accountId === request.accountId);
          if (!current) throw new RuntimeError('No saved account matches that ID.');
          const label = await this.dialogs.showInputBox({
            title: `Rename ${name} Account`,
            prompt: 'Enter a new label for this account (email addresses are redacted).',
            value: current.label,
            validateInput: input => input.trim() ? validateAccountLabel(input) : 'Enter an account label.',
          });
          if (label === undefined) return;
          const account = await vault.rename(request.accountId, label);
          void this.dialogs.showInformationMessage(`Renamed ${name} account to “${account.label}”.`);
          await this.refreshAfterChange();
          break;
        }
        case 'backup':
          await requireAccountCapability(this.vaults.capability(request.provider, 'backup')).backupCurrent();
          void this.dialogs.showInformationMessage(`Backed up the current ${name} sign-in.`);
          break;
        case 'restore': {
          const backups = requireAccountCapability(this.vaults.capability(request.provider, 'backup'));
          await this.restore(request.provider, backups, name, request.backupId);
          break;
        }
        case 'lock':
        case 'unlock': {
          const policyVault = requireAccountCapability(this.vaults.capability(request.provider, 'autoSwitch'));
          await policyVault.setAutoSwitchLock(request.action === 'lock');
          break;
        }
      }
    });
  }

  switchAccount(input?: unknown): Promise<AccountSwitchResult | undefined> {
    return this.perform('switch accounts', async () => {
      const target = input === undefined ? await this.chooseAccount() : readSwitchRequest(input);
      if (!target) return;
      const { provider, accountId } = target;
      return this.adapters[provider].switchAccount(this.vault(provider), accountId);
    });
  }

  afterAccountChange(provider: MultiAccountProvider): void {
    this.adapters[provider].afterCredentialChange?.();
  }

  private async perform<T>(failure: string, operation: () => Promise<T>): Promise<T | undefined> {
    if (this.busy || this.lifetime.signal.aborted) return;
    this.busy = true;
    this.publish({ type: 'accounts:busy', busy: true });
    try {
      return await operation();
    } catch (error) {
      if (!this.lifetime.signal.aborted) {
        const feedback = errorFeedback('accounts', `AgentDeck could not ${failure}.`, error);
        this.publish(feedback);
        void this.dialogs.showErrorMessage(feedback.message);
      }
      return undefined;
    } finally {
      this.busy = false;
      this.publish({ type: 'accounts:busy', busy: false });
    }
  }

  private async readDetails(provider: MultiAccountProvider, requestId: string): Promise<void> {
    const identified = { type: 'accounts:details' as const, provider, requestId };
    try {
      const vault = this.vault(provider);
      const [state, backups] = await Promise.all([vault.list(), this.vaults.capability(provider, 'backup')?.listBackups() ?? []]);
      const block = autoSwitchBlock(provider);
      this.publish({
        ...identified, status: 'available', accounts: state.accounts, backups, policy: state.policy,
        ...(state.lockUntil && { lockUntil: state.lockUntil }), ...(block && { autoSwitchBlock: block }),
      });
    } catch (error) {
      const { message, code } = errorFeedback('accounts', 'Could not read saved accounts. Use Refresh All to try again.', error);
      this.publish({ ...identified, status: 'unavailable', message, ...(code && { code }) });
    }
  }

  private async restore(provider: MultiAccountProvider, vault: BackupCapableVault, name: string, backupId: string): Promise<void> {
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
    if (result.changed) this.afterAccountChange(provider);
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
