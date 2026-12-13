import type { AccountBackupSummary, AccountSummary, AutoSwitchPolicy, MultiAccountProvider } from '../shared/accounts.js';
import { quotaRefreshKey } from '../shared/quotas.js';
import type { AccountPanelMessage, AccountPanelRequest, SavedQuotasUpdate } from '../shared/rpc.js';
import { element, feedbackText, type PostMessage } from './dom.js';

import { keyed, patch, patchSelect } from './patch.js';

type AccountAction = Extract<AccountPanelRequest, { type: 'accounts:action' }>;
type SavedQuotaCard = SavedQuotasUpdate['cards'][number];
const signInStatus: Record<AccountSummary['authState'], string> = {
  ok: 'Sign-in saved',
  expired: 'Sign-in expired',
  missing: 'Sign-in missing',
  unsupported: 'Sign-in unsupported',
};

export interface AccountProviderUiCapabilities {
  readonly supportsCodexOAuth: boolean;
  readonly supportsAntigravitySignIn: boolean;
  readonly supportsLegacyImport: boolean;
  readonly supportsBackups: boolean;
  readonly supportsAutoSwitch: boolean;
  readonly supportsCodexPolicyFields: boolean;
  readonly switchableProvider?: 'codex' | 'claude';
}

export const ACCOUNT_PROVIDER_UI: Readonly<Record<MultiAccountProvider, AccountProviderUiCapabilities>> = {
  codex: {
    supportsCodexOAuth: true,
    supportsAntigravitySignIn: false,
    supportsLegacyImport: true,
    supportsBackups: true,
    supportsAutoSwitch: true,
    supportsCodexPolicyFields: true,
    switchableProvider: 'codex',
  },
  claude: {
    supportsCodexOAuth: false,
    supportsAntigravitySignIn: false,
    supportsLegacyImport: false,
    supportsBackups: true,
    supportsAutoSwitch: true,
    supportsCodexPolicyFields: false,
    switchableProvider: 'claude',
  },
  antigravity: {
    supportsCodexOAuth: false,
    supportsAntigravitySignIn: true,
    supportsLegacyImport: false,
    supportsBackups: false,
    supportsAutoSwitch: false,
    supportsCodexPolicyFields: false,
  },
};

export class AccountPanel {
  #panel = element('accounts-panel', HTMLElement);
  #overview = element('quota-overview', HTMLElement);
  #openButton = element('open-accounts', HTMLButtonElement);
  #backButton = element('back-to-quotas', HTMLButtonElement);
  #providerButtons = [...document.querySelectorAll<HTMLButtonElement>('#account-providers button')];
  #accountList = element('managed-accounts', HTMLElement);
  #signIn = element('sign-in-codex', HTMLButtonElement);
  #signInAntigravity = element('sign-in-antigravity', HTMLButtonElement);
  #importLegacy = element('import-legacy', HTMLButtonElement);
  #detailsFeedback = element('account-details-feedback', HTMLElement);
  #actionFeedback = element('account-action-feedback', HTMLElement);
  #overviewFeedback = element('refresh-feedback', HTMLElement);
  #backups = element('account-backups', HTMLSelectElement);
  #backupControls = element('account-backup-controls', HTMLElement);
  #restore = element('restore-backup', HTMLButtonElement);
  #autoSwitch = element('auto-switch', HTMLFormElement);
  #desktopRestartControl = element('codex-desktop-restart-control', HTMLElement);
  #tokenRefreshControl = element('codex-token-refresh-control', HTMLElement);
  #policyFields = element('auto-switch-fields', HTMLFieldSetElement);
  #policyFeedback = element('auto-switch-feedback', HTMLElement);
  #lockButton = element('account-lock', HTMLButtonElement);
  #lockStatus = element('account-lock-status', HTMLElement);
  #policyInputs = {
    enabled: element('policy-enabled', HTMLInputElement),
    weeklyRemainingThreshold: element('policy-weeklyRemainingThreshold', HTMLInputElement),
    fiveHourRemainingThreshold: element('policy-fiveHourRemainingThreshold', HTMLInputElement),
    lockDurationMinutes: element('policy-lockDurationMinutes', HTMLInputElement),
    codexDesktopRestart: element('policy-codexDesktopRestart', HTMLSelectElement),
    codexBackgroundTokenRefresh: element('policy-codexBackgroundTokenRefresh', HTMLInputElement),
  };
  #policy: AutoSwitchPolicy | undefined;
  #policyDirty = false;
  #lockUntil = NaN;
  #provider: MultiAccountProvider = 'codex';
  #readId: string | undefined;
  #busy = false;
  #accounts: AccountSummary[] = [];
  #quotaCards = new Map<string, SavedQuotaCard>();

  constructor(private readonly postMessage: PostMessage,
    private readonly renderQuotaPreview: (card: SavedQuotaCard, label: string) => HTMLElement | undefined) {
    this.#openButton.addEventListener('click', () => this.open());
    this.#backButton.addEventListener('click', () => this.#setOpen(false));
    this.#panel.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !(event.target instanceof HTMLSelectElement)) this.#setOpen(false);
    });
    for (const button of this.#providerButtons) {
      const provider = button.dataset.provider;
      if (provider === 'codex' || provider === 'claude' || provider === 'antigravity') {
        button.addEventListener('click', () => this.#selectProvider(provider));
      }
    }
    this.#backups.addEventListener('change', () => { this.#restore.disabled = !this.#backups.value; });
    this.wireAction(this.#signIn, () => this.#capabilities.supportsCodexOAuth && ({ type: 'accounts:action', action: 'signIn', provider: 'codex' }));
    this.wireAction(this.#signInAntigravity, () => this.#capabilities.supportsAntigravitySignIn &&
      ({ type: 'accounts:action', action: 'signInAntigravity', provider: 'antigravity' }));
    this.wireAction(element('import-current', HTMLButtonElement), () => ({ type: 'accounts:action', action: 'importCurrent', provider: this.#provider }));
    this.wireAction(this.#importLegacy, () => this.#capabilities.supportsLegacyImport && ({ type: 'accounts:action', action: 'importLegacy', provider: 'codex' }));
    this.wireAction(element('backup-current', HTMLButtonElement), () => {
      const provider = this.#capabilities.switchableProvider;
      return this.#capabilities.supportsBackups && provider !== undefined && ({ type: 'accounts:action', action: 'backup', provider });
    });
    this.wireAction(this.#restore, () => {
      const provider = this.#capabilities.switchableProvider;
      return this.#capabilities.supportsBackups && provider !== undefined && this.#backups.value !== '' && {
        type: 'accounts:action',
        action: 'restore', provider, backupId: this.#backups.value,
      };
    });
    this.#wireLock(this.#lockButton);
    this.#autoSwitch.addEventListener('input', () => { this.#policyDirty = true; });
    this.#autoSwitch.addEventListener('submit', event => {
      event.preventDefault();
      const provider = this.#capabilities.switchableProvider;
      if (!this.#capabilities.supportsAutoSwitch || !provider || this.#busy || !this.#policy || !this.#autoSwitch.reportValidity()) return;
      const { enabled, weeklyRemainingThreshold, fiveHourRemainingThreshold, lockDurationMinutes, codexDesktopRestart } = this.#policyInputs;
      const restart = codexDesktopRestart.value;
      this.#sendAction({
        type: 'accounts:patchPolicy', provider,
        settings: {
          enabled: enabled.checked, weeklyRemainingThreshold: weeklyRemainingThreshold.valueAsNumber,
          fiveHourRemainingThreshold: fiveHourRemainingThreshold.value === '' ? null : fiveHourRemainingThreshold.valueAsNumber,
          lockDurationMinutes: lockDurationMinutes.valueAsNumber,
          ...(this.#capabilities.supportsCodexPolicyFields && { codexDesktopRestart: restart === 'off' || restart === 'auto' ? restart : 'manual',
            codexBackgroundTokenRefresh: this.#policyInputs.codexBackgroundTokenRefresh.checked }),
        },
      });
    });
  }

  get #capabilities(): AccountProviderUiCapabilities {
    return ACCOUNT_PROVIDER_UI[this.#provider];
  }

  wireAction(button: HTMLButtonElement, request: () => AccountAction | false) {
    button.dataset.accountAction = '';
    button.setAttribute('aria-disabled', String(this.#busy));
    button.onclick = event => {
      const control = event.currentTarget;
      if (!(control instanceof HTMLButtonElement) || this.#busy || control.disabled) return;
      const action = request();
      if (action) this.#sendAction(action);
    };
  }

  refreshFinished(requested: boolean) {
    this.#showLock();
    if (requested && !this.#panel.hidden) this.#readDetails();
  }

  updateQuotaCards(cards: SavedQuotasUpdate['cards']): void {
    this.#quotaCards = new Map(cards.map(card => [quotaRefreshKey(card), card]));
    if (!this.#panel.hidden) this.#renderAccounts();
  }

  handle(message: AccountPanelMessage) {
    if (message.type === 'ui:feedback') {
      const target = this.#panel.hidden ? this.#overviewFeedback : this.#actionFeedback;
      target.textContent = feedbackText(message);
      return;
    }
    if (message.type === 'accounts:readRejected') {
      if (this.#panel.hidden || !this.#readId) return;
      this.#readId = undefined;
      this.#detailsFeedback.textContent = 'Could not read saved accounts. Use Refresh All to try again.';
      return;
    }
    if (message.type === 'accounts:policySaved') {
      if (message.provider === this.#provider) this.#policyDirty = false;
      return;
    }
    if (message.type === 'accounts:changed') {
      if (!this.#panel.hidden && message.provider === this.#provider) this.#readDetails();
      return;
    }
    if (message.type === 'accounts:busy') {
      const completed = this.#busy && !message.busy;
      this.#setBusy(message.busy);
      if (completed && !this.#panel.hidden) this.#readDetails();
      return;
    }
    if (message.requestId !== this.#readId || message.provider !== this.#provider || this.#panel.hidden) return;
    this.#readId = undefined;
    if (message.status !== 'available') {
      this.#detailsFeedback.textContent = feedbackText(message);
      this.#showAccounts([]);
      this.#showBackups([]);
      this.#showPolicy();
      return;
    }
    this.#showAccounts(message.accounts);
    this.#showBackups(message.backups);
    this.#showPolicy(message.policy, message.lockUntil, message.autoSwitchBlock);
    this.#detailsFeedback.textContent = message.accounts.length ? '' : 'No saved accounts for this provider.';
  }

  open(): void {
    this.#setOpen(true);
  }

  #setOpen(open: boolean) {
    this.#panel.hidden = !open;
    this.#overview.hidden = open;
    this.#openButton.setAttribute('aria-expanded', String(open));
    (open ? this.#backButton : this.#openButton).focus();
    if (open) {
      this.#renderAccounts();
      this.#readDetails();
    }
  }

  #selectProvider(provider: MultiAccountProvider) {
    if (provider === this.#provider) return;
    this.#provider = provider;
    const capabilities = this.#capabilities;
    this.#actionFeedback.textContent = '';
    this.#signIn.hidden = !capabilities.supportsCodexOAuth;
    this.#signInAntigravity.hidden = !capabilities.supportsAntigravitySignIn;
    this.#importLegacy.hidden = !capabilities.supportsLegacyImport;
    this.#desktopRestartControl.hidden = !capabilities.supportsCodexPolicyFields;
    this.#tokenRefreshControl.hidden = !capabilities.supportsCodexPolicyFields;
    this.#backupControls.hidden = !capabilities.supportsBackups;
    this.#autoSwitch.hidden = !capabilities.supportsAutoSwitch;
    this.#policyDirty = false;
    for (const button of this.#providerButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.provider === provider));
    }
    this.#showAccounts([]);
    this.#showBackups([]);
    this.#showPolicy();
    this.#readDetails();
  }

  #readDetails() {
    this.#readId = crypto.randomUUID();
    this.#detailsFeedback.textContent = 'Reading saved accounts…';
    this.postMessage({ type: 'accounts:read', provider: this.#provider, requestId: this.#readId });
  }

  #setBusy(busy: boolean) {
    this.#busy = busy;
    this.#policyFields.disabled = busy || !this.#policy;
    for (const button of document.querySelectorAll('[data-account-action]')) {
      button.setAttribute('aria-disabled', String(busy));
    }
  }

  #sendAction(request: AccountPanelRequest) {
    this.#setBusy(true);
    (this.#panel.hidden ? this.#overviewFeedback : this.#actionFeedback).textContent = '';
    this.postMessage(request);
  }

  #showPolicy(policy?: AutoSwitchPolicy, lockUntil?: string, block?: string) {
    this.#policy = policy;
    this.#lockUntil = Date.parse(lockUntil ?? '');
    if (!this.#policyDirty) {
      const { enabled, weeklyRemainingThreshold, fiveHourRemainingThreshold, lockDurationMinutes, codexDesktopRestart } = this.#policyInputs;
      enabled.checked = policy?.enabled ?? false;
      weeklyRemainingThreshold.value = String(policy?.weeklyRemainingThreshold ?? '');
      fiveHourRemainingThreshold.value = String(policy?.fiveHourRemainingThreshold ?? '');
      lockDurationMinutes.value = String(policy?.lockDurationMinutes ?? '');
      codexDesktopRestart.value = policy?.codexDesktopRestart ?? 'manual';
      this.#policyInputs.codexBackgroundTokenRefresh.checked = policy?.codexBackgroundTokenRefresh === true;
    }
    this.#policyFields.disabled = this.#busy || !policy;
    this.#policyFeedback.textContent = block ?? '';
    this.#showLock();
  }

  #showLock() {
    const locked = this.#lockUntil > Date.now();
    const activeLock = this.#accountList.querySelector<HTMLButtonElement>('[data-account-lock]');
    const moveFocus = activeLock && document.activeElement === this.#lockButton;
    this.#lockButton.hidden = !!activeLock;
    const button = activeLock ?? this.#lockButton;
    const duration = this.#policy?.lockDurationMinutes;
    button.textContent = locked ? 'Unlock Auto-Switch' : duration ? `Lock ${duration}m` : 'Lock Auto-Switch';
    button.disabled = !locked && !duration;
    if (moveFocus && !button.disabled) button.focus({ preventScroll: true });
    this.#lockStatus.textContent = locked ? `Locked until ${new Date(this.#lockUntil).toLocaleString()}` : '';
  }

  #wireLock(button: HTMLButtonElement): void {
    button.setAttribute('aria-describedby', this.#lockStatus.id);
    this.wireAction(button, () => {
      const provider = this.#capabilities.switchableProvider;
      return this.#capabilities.supportsAutoSwitch && provider !== undefined && ({
        type: 'accounts:action',
        action: this.#lockUntil > Date.now() ? 'unlock' : 'lock', provider,
      });
    });
  }

  #showAccounts(accounts: AccountSummary[]) {
    this.#accounts = accounts;
    this.#renderAccounts();
  }

  #renderAccounts() {
    const rows = this.#accounts.map(account => {
      const key = quotaRefreshKey(account);
      const row = keyed(document.createElement('li'), key);
      const label = document.createElement('strong');
      label.textContent = account.label;
      const status = document.createElement('span');
      status.className = 'account-sign-in-status';
      status.dataset.signIn = account.authState;
      status.textContent = signInStatus[account.authState];
      row.append(label);
      if (account.planTier) {
        const plan = document.createElement('span');
        plan.className = 'badge';
        plan.textContent = account.planTier;
        row.append(plan);
      }
      row.append(status);
      if (account.isActive) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = 'Active';
        row.append(badge);
        if (ACCOUNT_PROVIDER_UI[account.provider].supportsAutoSwitch) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'account-control';
          button.dataset.accountLock = '';
          button.dataset.focusId = `account-lock:${key}`;
          this.#wireLock(button);
          row.append(button);
        }
      } else {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'account-control';
        button.textContent = 'Switch';
        button.dataset.focusId = `account-switch:${account.provider}:${account.accountId}`;
        button.setAttribute('aria-label', `Switch to ${account.label}`);
        this.wireAction(button, () => ({ type: 'accounts:action', action: 'switch', provider: account.provider, accountId: account.accountId }));
        row.append(button);
      }
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'account-control';
      rename.textContent = 'Rename';
      rename.dataset.focusId = `account-rename:${key}`;
      rename.setAttribute('aria-label', `Rename ${account.label}`);
      this.wireAction(rename, () => ({
        type: 'accounts:action', action: 'rename', provider: account.provider, accountId: account.accountId,
      }));
      row.append(rename);
      const card = this.#quotaCards.get(key);
      const preview = card && this.renderQuotaPreview(card, account.label);
      if (preview) row.append(preview);
      return row;
    });
    patch(this.#accountList, rows, () => this.#providerButtons.find(button => button.dataset.provider === this.#provider));
    this.#showLock();
  }

  #showBackups(backups: AccountBackupSummary[]) {
    const selected = this.#backups.value;
    const next = document.createElement('select');
    next.append(keyed(new Option(backups.length ? 'Choose a backup' : 'No backups', ''), 'placeholder'));
    for (const backup of backups) {
      const time = new Date(backup.createdAt).toLocaleString();
      next.append(keyed(new Option(`${time} · ${backup.backupId.slice(-6)}`, backup.backupId), backup.backupId));
    }
    if (backups.some(backup => backup.backupId === selected)) next.value = selected;
    patchSelect(this.#backups, next, () => {
      this.#backups.disabled = !backups.length;
      this.#restore.disabled = !this.#backups.value;
    });
  }
}
