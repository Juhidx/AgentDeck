import type { AlertQuietSettings, AlertRecord } from '../shared/alerts.js';
import { isLiveProvider } from '../shared/providers.js';
import type { ActivityMessage, UiFeedback } from '../shared/rpc.js';
import { alertAction, providerDisplayName, shortTime, textElement, timeElement } from './activity-format.js';
import { AlertSettingsForm } from './alert-settings.js';
import { element, feedbackText, type PostMessage } from './dom.js';
import { keyed, patch } from './patch.js';
import { isAlertFilter, type DashboardState } from './state.js';

const outcomeNames = {
  disabled: 'Desktop alerts off', muted: 'Muted', focused: 'VS Code was focused', filtered: 'Category turned off',
  'short-turn': 'Below minimum duration',
  queued: 'Queued', sending: 'Sending', sent: 'Sent to desktop', failed: 'Desktop delivery failed',
} as const;

/**
 * Alert history filters/list, alert settings form, and bottom alert status/snooze strip.
 */
export class AlertHistoryView {
  #historyList = element('alert-history', HTMLElement);
  #historyFeedback = element('alert-history-feedback', HTMLElement);
  #historyFilter = element('alert-filter', HTMLSelectElement);
  #historyProviderFilter = element('alert-provider-filter', HTMLSelectElement);
  #alertSettings: AlertSettingsForm;
  #alertQuickControl = element('alert-quick-control', HTMLSelectElement);
  #alertQuickFeedback = element('alert-quick-feedback', HTMLElement);
  #alertStripSummary = element('alert-strip-summary', HTMLButtonElement);
  #alertStripToggle = element('alert-strip-toggle', HTMLButtonElement);

  #alertQuiet: AlertQuietSettings | undefined;
  #alertStrip: Extract<ActivityMessage, { type: 'alerts:strip' }> | undefined;
  #history: AlertRecord[] = [];

  constructor(
    private readonly postMessage: PostMessage,
    private readonly state: DashboardState,
  ) {
    this.#alertSettings = new AlertSettingsForm(postMessage);
    this.#historyFilter.value = this.state.alertFilter;
    this.#historyProviderFilter.value = this.state.alertProviderFilter;

    this.#alertQuickControl.addEventListener('change', () => this.#requestAlertQuietChange(this.#alertQuickControl.value));
    this.#alertStripToggle.addEventListener('click', () => this.#requestAlertQuietChange('toggle'));
    this.#historyFilter.addEventListener('change', () => {
      if (isAlertFilter(this.#historyFilter.value)) this.state.selectAlertFilter(this.#historyFilter.value);
      this.#renderHistory();
    });
    this.#historyProviderFilter.addEventListener('change', () => {
      const provider = this.#historyProviderFilter.value;
      if (provider === 'all' || isLiveProvider(provider)) this.state.selectAlertProviderFilter(provider);
      this.#renderHistory();
    });
  }

  updateAlerts(message: Extract<ActivityMessage, { type: 'alerts:update' }>): void {
    this.#historyFeedback.textContent = '';
    this.#history = message.snapshot.history;
    this.#alertSettings.update(message.snapshot.settings);
    this.#renderHistory();
  }

  handleSettingsResult(message: Extract<ActivityMessage, { type: 'alerts:settingsResult' }>): void {
    this.#alertSettings.handle(message);
  }

  updateStrip(message: Extract<ActivityMessage, { type: 'alerts:strip' }>): void {
    this.#alertStrip = message;
    this.#renderAlertStrip();
  }

  updateQuiet(settings: AlertQuietSettings): void {
    this.#alertQuiet = settings;
    this.#renderAlertStrip();
  }

  snoozeSaved(): void {
    this.#setAlertQuickPending(false);
  }

  showFeedback(message: UiFeedback<'alerts' | 'alerts:snooze'>): void {
    if (message.scope === 'alerts') {
      this.#historyFeedback.textContent = feedbackText(message);
      return;
    }
    this.#setAlertQuickPending(false);
    this.#alertQuickFeedback.textContent = feedbackText(message);
  }

  #renderHistory(): void {
    const category = this.state.alertFilter;
    const provider = this.state.alertProviderFilter;
    const records = this.#history.filter(record => (category === 'all' || category === record.category) &&
      (provider === 'all' || provider === record.event.provider));
    if (!records.length) {
      patch(this.#historyList, [category === 'all' && provider === 'all' ? 'No alerts recorded.' : 'No alerts match these filters.']);
      return;
    }
    const list = document.createElement('ul');
    list.className = 'alert-list';
    for (const record of records) {
      const { event } = record;
      const item = keyed(document.createElement('li'), record.id);
      const action = alertAction(event);
      const name = providerDisplayName(event.provider);
      const account = (event.kind === 'quota.reset' || event.kind === 'quota.low') && event.accountLabel ? ` (${event.accountLabel})` : '';
      item.append(textElement('strong', `${name}${account} · ${action}`));
      const meta = textElement('div', `${outcomeNames[record.delivery] ?? record.delivery} · `, 'muted');
      meta.append(timeElement(event.occurredAt));
      item.append(meta);
      list.append(item);
    }
    patch(this.#historyList, [list]);
  }

  #renderAlertStrip(): void {
    if (!this.#alertQuiet) return;
    const { muted, snoozedUntil } = this.#alertQuiet;
    const until = snoozedUntil === 'indefinite' ? 'resumed' : snoozedUntil ? shortTime(snoozedUntil) : '';
    const placeholder = this.#alertQuickControl.options[0];
    const toggleOption = this.#alertQuickControl.options[1];
    const quietLabel = until ? `Snoozed until ${until}` : muted ? 'Alerts muted' : '';
    const action = until ? 'End snooze' : muted ? 'Unmute alerts' : 'Mute alerts';
    if (placeholder) placeholder.textContent = quietLabel || 'Alerts';
    if (toggleOption) toggleOption.textContent = action;
    this.#alertStripToggle.textContent = action;
    this.#alertStripToggle.disabled = false;
    if (!this.#alertStrip) return;
    const { desktopEnabled, sound, latest } = this.#alertStrip;
    const soundStatus = sound ? 'Sound on' : 'Sound off';
    const status = quietLabel || (desktopEnabled ? soundStatus : 'Desktop alerts off');
    let text = status;
    if (latest) {
      const provider = providerDisplayName(latest.provider);
      const latestAction = latest.kind === 'account.switched' ? 'Account switched' : alertAction(latest);
      text += ` · Last: ${provider} · ${latestAction} (${shortTime(latest.occurredAt)})`;
    }
    this.#alertStripSummary.textContent = text;
    this.#alertStripSummary.setAttribute('aria-label', `Open Alerts. ${text}`);
    this.#alertStripSummary.title = text;
  }

  #setAlertQuickPending(pending: boolean): void {
    this.#alertQuickControl.disabled = pending;
    this.#alertStripToggle.setAttribute('aria-disabled', String(pending));
    if (pending) this.#alertStripToggle.setAttribute('aria-busy', 'true');
    else this.#alertStripToggle.removeAttribute('aria-busy');
  }

  #requestAlertQuietChange(selection: string): void {
    if (!selection || this.#alertQuickControl.disabled) return;
    this.#alertQuickControl.value = '';
    this.#setAlertQuickPending(true);
    this.#alertQuickFeedback.textContent = '';
    if (selection === 'toggle') this.postMessage({ type: 'alerts:toggleSnooze' });
    else if (selection === 'indefinite') this.postMessage({ type: 'alerts:toggleSnooze', indefinite: true });
    else this.postMessage({ type: 'alerts:toggleSnooze', minutes: Number(selection) });
  }
}
