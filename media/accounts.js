/* exported AccountPanel */
class AccountPanel {
  #panel = document.getElementById('accounts-panel');
  #overview = document.getElementById('quota-overview');
  #openButton = document.getElementById('open-accounts');
  #backButton = document.getElementById('back-to-quotas');
  #providerButtons = [...document.querySelectorAll('#account-providers button')];
  #accountList = document.getElementById('managed-accounts');
  #signIn = document.getElementById('sign-in-codex');
  #signInAntigravity = document.getElementById('sign-in-antigravity');
  #importLegacy = document.getElementById('import-legacy');
  #detailsFeedback = document.getElementById('account-details-feedback');
  #actionFeedback = document.getElementById('account-action-feedback');
  #overviewFeedback = document.getElementById('refresh-feedback');
  #refresh = document.getElementById('accounts-refresh');
  #refreshFeedback = document.getElementById('accounts-refresh-feedback');
  #backups = document.getElementById('account-backups');
  #backupControls = document.getElementById('account-backup-controls');
  #restore = document.getElementById('restore-backup');
  #autoSwitch = document.getElementById('auto-switch');
  #desktopRestartControl = document.getElementById('codex-desktop-restart-control');
  #tokenRefreshControl = document.getElementById('codex-token-refresh-control');
  #policyFields = document.getElementById('auto-switch-fields');
  #policyFeedback = document.getElementById('auto-switch-feedback');
  #lockButton = document.getElementById('account-lock');
  #lockStatus = document.getElementById('account-lock-status');
  #policy;
  #policyDirty = false;
  #lockUntil;
  #provider = 'codex';
  #readId;
  #busy = false;
  #vscode;

  constructor(vscode, refreshQuotas) {
    this.#vscode = vscode;
    this.#openButton.addEventListener('click', () => this.#setOpen(true));
    this.#backButton.addEventListener('click', () => this.#setOpen(false));
    this.#panel.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !(event.target instanceof HTMLSelectElement)) this.#setOpen(false);
    });
    for (const button of this.#providerButtons) {
      button.addEventListener('click', () => this.#selectProvider(button.dataset.provider));
    }
    this.#refresh.addEventListener('click', refreshQuotas);
    this.#backups.addEventListener('change', () => { this.#restore.disabled = !this.#backups.value; });
    this.wireAction(this.#signIn, () => this.#provider === 'codex' && ({ action: 'signIn', provider: 'codex' }));
    this.wireAction(this.#signInAntigravity, () => this.#provider === 'antigravity' &&
      ({ action: 'signInAntigravity', provider: 'antigravity' }));
    this.wireAction(document.getElementById('import-current'), () => ({ action: 'importCurrent', provider: this.#provider }));
    this.wireAction(this.#importLegacy, () => this.#provider === 'codex' && ({ action: 'importLegacy', provider: 'codex' }));
    this.wireAction(document.getElementById('backup-current'), () => ({ action: 'backup', provider: this.#provider }));
    this.wireAction(this.#restore, () => this.#backups.value && {
      action: 'restore', provider: this.#provider, backupId: this.#backups.value,
    });
    this.wireAction(this.#lockButton, () => ({
      action: this.#lockUntil > Date.now() ? 'unlock' : 'lock', provider: this.#provider,
    }));
    this.#autoSwitch.addEventListener('input', () => { this.#policyDirty = true; });
    this.#autoSwitch.addEventListener('submit', event => {
      event.preventDefault();
      if (this.#busy || !this.#policy || !this.#autoSwitch.reportValidity()) return;
      const { enabled, weeklyRemainingThreshold, fiveHourRemainingThreshold, lockDurationMinutes, codexDesktopRestart } = this.#autoSwitch.elements;
      this.#sendAction({
        type: 'accounts:patchPolicy', provider: this.#provider,
        settings: {
          enabled: enabled.checked, weeklyRemainingThreshold: weeklyRemainingThreshold.valueAsNumber,
          fiveHourRemainingThreshold: fiveHourRemainingThreshold.value === '' ? null : fiveHourRemainingThreshold.valueAsNumber,
          lockDurationMinutes: lockDurationMinutes.valueAsNumber,
          ...(this.#provider === 'codex' && { codexDesktopRestart: codexDesktopRestart.value,
            codexBackgroundTokenRefresh: this.#autoSwitch.elements.codexBackgroundTokenRefresh.checked }),
        },
      });
    });
  }

  wireAction(button, request) {
    button.dataset.accountAction = '';
    button.setAttribute('aria-disabled', String(this.#busy));
    button.addEventListener('click', () => {
      if (this.#busy || button.disabled) return;
      const action = request();
      if (!action) return;
      this.#sendAction({ type: 'accounts:action', ...action });
    });
  }

  refreshStarted() {
    this.#refresh.disabled = true;
    this.#refreshFeedback.textContent = '';
  }

  refreshFinished(message = '') {
    const refreshed = this.#refresh.disabled;
    this.#refresh.disabled = false;
    this.#refreshFeedback.textContent = message;
    this.#showLock();
    if (refreshed && !this.#panel.hidden) this.#readDetails();
  }

  handle(message) {
    if (message.type === 'ui:feedback') {
      const target = this.#panel.hidden ? this.#overviewFeedback : this.#actionFeedback;
      target.textContent = feedbackText(message);
      target.hidden = false;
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

  #setOpen(open) {
    this.#panel.hidden = !open;
    this.#overview.hidden = open;
    this.#openButton.setAttribute('aria-expanded', String(open));
    (open ? this.#backButton : this.#openButton).focus();
    if (open) this.#readDetails();
  }

  #selectProvider(provider) {
    if (provider === this.#provider) return;
    this.#provider = provider;
    this.#actionFeedback.hidden = true;
    this.#signIn.hidden = provider !== 'codex';
    this.#signInAntigravity.hidden = provider !== 'antigravity';
    this.#importLegacy.hidden = provider !== 'codex';
    this.#desktopRestartControl.hidden = provider !== 'codex';
    this.#tokenRefreshControl.hidden = provider !== 'codex';
    this.#backupControls.hidden = provider === 'antigravity';
    this.#autoSwitch.hidden = provider === 'antigravity';
    this.#policyDirty = false;
    for (const button of this.#providerButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.provider === provider));
    }
    this.#accountList.replaceChildren();
    this.#showBackups([]);
    this.#showPolicy();
    this.#readDetails();
  }

  #readDetails() {
    this.#readId = crypto.randomUUID();
    this.#detailsFeedback.textContent = 'Reading saved accounts…';
    this.#vscode.postMessage({ type: 'accounts:read', provider: this.#provider, requestId: this.#readId });
  }

  #setBusy(busy) {
    this.#busy = busy;
    this.#policyFields.disabled = busy || !this.#policy;
    for (const button of document.querySelectorAll('[data-account-action]')) {
      button.setAttribute('aria-disabled', String(busy));
    }
  }

  #sendAction(request) {
    this.#setBusy(true);
    (this.#panel.hidden ? this.#overviewFeedback : this.#actionFeedback).hidden = true;
    this.#vscode.postMessage(request);
  }

  #showPolicy(policy, lockUntil, block) {
    this.#policy = policy;
    this.#lockUntil = Date.parse(lockUntil ?? '');
    if (!this.#policyDirty) {
      const { enabled, weeklyRemainingThreshold, fiveHourRemainingThreshold, lockDurationMinutes, codexDesktopRestart } = this.#autoSwitch.elements;
      enabled.checked = policy?.enabled ?? false;
      weeklyRemainingThreshold.value = policy?.weeklyRemainingThreshold ?? '';
      fiveHourRemainingThreshold.value = policy?.fiveHourRemainingThreshold ?? '';
      lockDurationMinutes.value = policy?.lockDurationMinutes ?? '';
      codexDesktopRestart.value = policy?.codexDesktopRestart ?? 'manual';
      this.#autoSwitch.elements.codexBackgroundTokenRefresh.checked = policy?.codexBackgroundTokenRefresh === true;
    }
    this.#policyFields.disabled = this.#busy || !policy;
    this.#policyFeedback.textContent = block ?? '';
    this.#showLock();
  }

  #showLock() {
    const locked = this.#lockUntil > Date.now();
    this.#lockButton.textContent = locked ? 'Unlock Auto-Switch' : 'Lock Auto-Switch';
    this.#lockButton.disabled = !locked && !this.#policy?.lockDurationMinutes;
    this.#lockStatus.textContent = locked ? `Locked until ${new Date(this.#lockUntil).toLocaleString()}` : '';
  }

  #showAccounts(accounts) {
    const focused = document.activeElement?.dataset.switchAccount;
    const rows = accounts.map(account => {
      const row = document.createElement('li');
      const label = document.createElement('strong');
      label.textContent = account.label;
      row.append(label);
      if (account.planTier) row.append(` · ${account.planTier}`);
      if (account.isActive) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = 'Active';
        row.append(badge);
      } else {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'account-control';
        button.textContent = 'Switch';
        button.dataset.switchAccount = account.accountId;
        button.setAttribute('aria-label', `Switch to ${account.label}`);
        this.wireAction(button, () => ({ action: 'switch', provider: account.provider, accountId: account.accountId }));
        row.append(button);
      }
      return row;
    });
    this.#accountList.replaceChildren(...rows);
    if (!focused) return;
    const next = [...this.#accountList.querySelectorAll('button')].find(button => button.dataset.switchAccount === focused);
    (next ?? this.#providerButtons.find(button => button.dataset.provider === this.#provider))?.focus();
  }

  #showBackups(backups) {
    const selected = this.#backups.value;
    const options = backups.map(backup => {
      const time = new Date(backup.createdAt).toLocaleString();
      return new Option(`${time} · ${backup.backupId.slice(-6)}`, backup.backupId);
    });
    this.#backups.replaceChildren(new Option(backups.length ? 'Choose a backup' : 'No backups', ''), ...options);
    if (backups.some(backup => backup.backupId === selected)) this.#backups.value = selected;
    this.#backups.disabled = !backups.length;
    this.#restore.disabled = !this.#backups.value;
  }
}
