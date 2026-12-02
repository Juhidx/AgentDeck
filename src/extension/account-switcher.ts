import * as vscode from 'vscode';
import { AccountVaultRegistry } from '../runtime/accounts/registry';
import { isSavedAccountId } from '../runtime/accounts/index-store';
import { object, RuntimeError } from '../runtime/files';
import { AccountSwitchRequest, AccountSwitchResult } from '../shared/accounts';
import { quotaProviderNames } from '../shared/quotas';

const switchableProviders = ['codex', 'claude'] as const;

export class AccountSwitcher {
  private busy = false;

  constructor(
    private readonly vaults: AccountVaultRegistry,
    private readonly refreshQuotas: () => Promise<void>,
    private readonly setBusy: (busy: boolean) => void,
  ) {}

  async run(input?: unknown): Promise<AccountSwitchResult | undefined> {
    if (this.busy) return;
    this.busy = true;
    this.setBusy(true);
    try {
      const target = input === undefined ? await this.chooseAccount() : readSwitchRequest(input);
      if (!target) return;
      const { provider, accountId } = target;
      const vault = this.vaults.find(provider);
      if (!vault) throw new RuntimeError('That provider does not support switching saved accounts.');
      const result = await vault.switchTo(accountId);
      const label = `${quotaProviderNames[provider]} · ${result.account.label}`;
      void vscode.window.showInformationMessage(result.changed ? `Switched to ${label}.` : `${label} is already active.`);
      try {
        await this.refreshQuotas();
      } catch {
        void vscode.window.showWarningMessage('AgentDeck could not refresh the quota cards. Use Refresh to try again.');
      }
      return result;
    } catch (error) {
      const details = error instanceof RuntimeError ? ` ${error.message}` : '';
      void vscode.window.showErrorMessage(`AgentDeck could not switch accounts.${details}`);
      return undefined;
    } finally {
      this.busy = false;
      this.setBusy(false);
    }
  }

  private async chooseAccount(): Promise<AccountSwitchRequest | undefined> {
    const readings = await Promise.allSettled(switchableProviders.map(async provider => {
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
      void vscode.window.showInformationMessage('No alternate Codex or Claude Code account is saved.');
      return;
    }
    if (incomplete) void vscode.window.showWarningMessage('AgentDeck could only read part of the saved account list.');
    return (await vscode.window.showQuickPick(choices, {
      title: 'Switch Provider Account',
      placeHolder: 'Choose a saved Codex or Claude Code account',
      matchOnDescription: true,
    }))?.target;
  }
}

function readSwitchRequest(input: unknown): AccountSwitchRequest {
  const value = object(input);
  const provider = switchableProviders.find(candidate => candidate === value?.provider);
  if (!provider || !isSavedAccountId(value?.accountId)) {
    throw new RuntimeError('Select a saved Codex or Claude Code account.');
  }
  return { provider, accountId: value.accountId };
}
