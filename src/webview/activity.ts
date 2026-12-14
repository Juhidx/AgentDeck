import type { LiveProvider } from '../shared/providers.js';
import type { ActivityMessage, HookCardsUpdate, UiFeedback } from '../shared/rpc.js';
import { AlertHistoryView } from './activity-alerts.js';
import { LiveSessionsView } from './activity-live.js';
import type { PostMessage } from './dom.js';
import type { DashboardState } from './state.js';

export { AlertHistoryView, LiveSessionsView };

/**
 * Facade coordinating the Live sessions view and Alert history/strip view in the sidebar.
 */
export class ActivityViewController {
  readonly live: LiveSessionsView;
  readonly alerts: AlertHistoryView;

  constructor(
    postMessage: PostMessage,
    state: DashboardState,
    relayActions: (jobId: string, provider: LiveProvider, sessionKey: string) => HTMLElement | undefined,
  ) {
    this.live = new LiveSessionsView(postMessage, state, relayActions);
    this.alerts = new AlertHistoryView(postMessage, state);
  }

  dispose(): void {
    this.live.dispose();
  }

  refreshRelayActions(): void {
    this.live.refreshRelayActions();
  }

  handle(message: ActivityMessage | HookCardsUpdate | UiFeedback<'hookSetup'>): void {
    switch (message.type) {
      case 'quotas:hookStatus':
        this.live.updateHookStatus(message.providers);
        break;
      case 'live:update':
        this.live.updateLive(message);
        break;
      case 'live:clearTitles':
        this.live.clearTitles();
        break;
      case 'alerts:update':
        this.alerts.updateAlerts(message);
        break;
      case 'alerts:settingsResult':
        this.alerts.handleSettingsResult(message);
        break;
      case 'alerts:strip':
        this.alerts.updateStrip(message);
        break;
      case 'alerts:quiet':
        this.alerts.updateQuiet(message.settings);
        break;
      case 'alerts:snoozeSaved':
        this.alerts.snoozeSaved();
        break;
      case 'ui:feedback':
        if (message.scope === 'hookSetup') this.live.showHookSetupFeedback({ ...message, scope: message.scope });
        else if (message.scope === 'live' || message.scope === 'live:dismissSession') this.live.showLiveFeedback({ ...message, scope: message.scope });
        else this.alerts.showFeedback({ ...message, scope: message.scope });
        break;
    }
  }
}

export function createActivityPanel(
  postMessage: PostMessage,
  state: DashboardState,
  relayActions: (jobId: string, provider: LiveProvider, sessionKey: string) => HTMLElement | undefined,
): ActivityViewController {
  return new ActivityViewController(postMessage, state, relayActions);
}
