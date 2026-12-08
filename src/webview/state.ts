import { isLiveProvider, type LiveProvider } from '../shared/providers.js';
import type { AlertCategory } from '../shared/alerts.js';
import type { ContextTitleProvider, SidebarTab } from '../shared/rpc.js';

const sidebarTabs = ['quotas', 'live', 'alerts', 'relay'] as const;
const alertCategories = ['all', 'completion', 'input', 'failure', 'quotaReset', 'lowQuota', 'autoSwitch', 'relayJob'] as const;
const disclosureLimit = 1024;
export type LiveFilter = 'all' | LiveProvider;
export type AlertFilter = 'all' | AlertCategory;

interface PersistedState {
  selectedTab: string;
  conversations: Partial<Record<ContextTitleProvider, string>>;
  disclosures: [string, boolean][];
  liveFilter: LiveFilter;
  alertFilter: AlertFilter;
  alertProviderFilter: LiveFilter;
}

export function isAlertFilter(value: unknown): value is AlertFilter {
  return alertCategories.some(category => category === value);
}

export class DashboardState {
  #tab: SidebarTab;
  #conversations: PersistedState['conversations'] = {};
  #disclosures = new Map<string, boolean>();
  #liveFilter: LiveFilter = 'all';
  #alertFilter: AlertFilter = 'all';
  #alertProviderFilter: LiveFilter = 'all';

  constructor(value: unknown, private readonly save: (state: PersistedState) => void) {
    const stored = value && typeof value === 'object' ? value : {};
    const tab = 'selectedTab' in stored ? stored.selectedTab : undefined;
    this.#tab = sidebarTabs.find(candidate => `tab-${candidate}` === tab) ?? 'quotas';
    const conversations = 'conversations' in stored ? stored.conversations : undefined;
    if (conversations && typeof conversations === 'object') {
      for (const provider of ['codex', 'antigravity'] as const) {
        const sessionId: unknown = Object.getOwnPropertyDescriptor(conversations, provider)?.value;
        if (typeof sessionId === 'string') this.#conversations[provider] = sessionId;
      }
    }
    if ('disclosures' in stored && Array.isArray(stored.disclosures)) {
      for (const entry of stored.disclosures.slice(-disclosureLimit)) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'boolean') {
          this.#disclosures.set(entry[0], entry[1]);
        }
      }
    }
    if ('liveFilter' in stored && isLiveProvider(stored.liveFilter)) this.#liveFilter = stored.liveFilter;
    if ('alertFilter' in stored && isAlertFilter(stored.alertFilter)) this.#alertFilter = stored.alertFilter;
    if ('alertProviderFilter' in stored && isLiveProvider(stored.alertProviderFilter)) {
      this.#alertProviderFilter = stored.alertProviderFilter;
    }
  }

  get tab() { return this.#tab; }
  get liveFilter() { return this.#liveFilter; }
  get alertFilter() { return this.#alertFilter; }
  get alertProviderFilter() { return this.#alertProviderFilter; }

  selectTab(tab: SidebarTab) {
    this.#tab = tab;
    this.#persist();
  }

  selectLiveFilter(filter: LiveFilter) {
    this.#liveFilter = filter;
    this.#persist();
  }

  selectAlertFilter(filter: AlertFilter) {
    this.#alertFilter = filter;
    this.#persist();
  }

  selectAlertProviderFilter(filter: LiveFilter) {
    this.#alertProviderFilter = filter;
    this.#persist();
  }

  selectedConversation(provider: ContextTitleProvider) {
    return this.#conversations[provider];
  }

  selectConversation(provider: ContextTitleProvider, sessionId: string) {
    this.#conversations[provider] = sessionId;
    this.#persist();
  }

  isOpen(key: string, defaultOpen = false) {
    return this.#disclosures.get(key) ?? defaultOpen;
  }

  setOpen(key: string, open: boolean) {
    if (this.#disclosures.get(key) === open) return;
    this.#disclosures.delete(key);
    this.#disclosures.set(key, open);
    const oldest = this.#disclosures.keys().next().value;
    if (this.#disclosures.size > disclosureLimit && oldest !== undefined) this.#disclosures.delete(oldest);
    this.#persist();
  }

  #persist() {
    this.save({
      selectedTab: `tab-${this.#tab}`,
      conversations: { ...this.#conversations },
      disclosures: [...this.#disclosures],
      liveFilter: this.#liveFilter,
      alertFilter: this.#alertFilter,
      alertProviderFilter: this.#alertProviderFilter,
    });
  }
}
