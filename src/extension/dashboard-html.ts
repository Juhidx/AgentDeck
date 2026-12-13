import { multiAccountProviders } from '../shared/accounts';
import { PROVIDER_CATALOG, type Provider } from '../shared/providers';

export function dashboardHtml(source: string, script: string, style: string): string {
  const graphIcon = '<svg class="ui-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 2.5v11h11M5.5 10l2.5-3 2 1.5 3-4"/></svg>';
  const refreshIcon = '<svg class="ui-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7"/><path d="M13.5 2.5v2.8h-2.8"/></svg>';
  const eyeIcon = '<svg class="ui-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4-6.5-4-6.5-4Z"/><circle cx="8" cy="8" r="2"/></svg>';
  const gearIcon = '<svg class="ui-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="2.2"/><path d="M12.9 9.7a1.1 1.1 0 0 0 .2 1.2l.04.04a1.3 1.3 0 1 1-1.84 1.84l-.04-.04a1.1 1.1 0 0 0-1.2-.2 1.1 1.1 0 0 0-.66 1v.12a1.3 1.3 0 1 1-2.6 0v-.06a1.1 1.1 0 0 0-.72-1 1.1 1.1 0 0 0-1.2.2l-.04.04a1.3 1.3 0 1 1-1.84-1.84l.04-.04a1.1 1.1 0 0 0 .2-1.2 1.1 1.1 0 0 0-1-.66H2.2a1.3 1.3 0 1 1 0-2.6h.06a1.1 1.1 0 0 0 1-.72 1.1 1.1 0 0 0-.2-1.2l-.04-.04a1.3 1.3 0 1 1 1.84-1.84l.04.04a1.1 1.1 0 0 0 1.2.2h.05a1.1 1.1 0 0 0 .66-1V2.2a1.3 1.3 0 1 1 2.6 0v.06a1.1 1.1 0 0 0 .66 1 1.1 1.1 0 0 0 1.2-.2l.04-.04a1.3 1.3 0 1 1 1.84 1.84l-.04.04a1.1 1.1 0 0 0-.2 1.2v.05a1.1 1.1 0 0 0 1 .66h.12a1.3 1.3 0 1 1 0 2.6h-.06a1.1 1.1 0 0 0-1 .66Z"/></svg>';
  const reorderBar = (provider: Provider) => `<div class="provider-reorder-bar">
    <span class="provider-reorder-label">${PROVIDER_CATALOG[provider].name}</span>
    <button type="button" class="icon-button reorder-move" data-move-provider="${provider}" data-direction="-1" aria-label="Move ${PROVIDER_CATALOG[provider].name} up" title="Move up">↑</button>
    <button type="button" class="icon-button reorder-move" data-move-provider="${provider}" data-direction="1" aria-label="Move ${PROVIDER_CATALOG[provider].name} down" title="Move down">↓</button>
  </div>`;
  const accountButtons = multiAccountProviders.map((provider, index) =>
    `<button type="button" data-provider="${provider}" aria-pressed="${index === 0}">${PROVIDER_CATALOG[provider].name}</button>`).join('\n');
  const liveButtons = Object.values(PROVIDER_CATALOG).map(({ id, name, shortName, monogram }) =>
    id === 'antigravity'
      ? `<button type="button" data-provider="${id}" aria-label="${monogram} (${name})" aria-pressed="false">${monogram}</button>`
      : `<button type="button" data-provider="${id}" aria-label="${name}" aria-pressed="false">${shortName}</button>`).join('\n');
  const alertProviders = Object.values(PROVIDER_CATALOG).map(({ id, name }) =>
    `<option value="${id}">${name}</option>`).join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${source}; style-src ${source};">
  <link rel="stylesheet" href="${style}">
  <script type="module" src="${script}"></script>
  <title>AgentDeck</title>
</head>
<body>
  <div class="dashboard-content">
  <header id="dashboard-toolbar" class="dashboard-actions dashboard-toolbar" aria-label="AgentDeck controls">
    <span class="brand-title">AGENTDECK</span>
    <div class="toolbar-icons">
      <button id="refresh" class="icon-button" type="button" title="Refresh all providers and accounts" aria-label="Refresh all providers and accounts">${refreshIcon}</button>
      <button id="open-analytics" class="icon-button" type="button" title="Open Usage Analytics" aria-label="Open Usage Analytics" hidden>${graphIcon}</button>
      <select id="alert-quick-control" class="toolbar-select" aria-label="Mute or snooze alerts">
        <option value="" selected disabled>Alerts</option>
        <option value="toggle">Mute alerts</option>
        <option value="15">Snooze for 15 minutes</option>
        <option value="30">Snooze for 30 minutes</option>
        <option value="60">Snooze for 1 hour</option>
        <option value="indefinite">Snooze until resumed</option>
      </select>
      <button id="mask-emails" class="icon-button" type="button" aria-pressed="false"
        title="Mask email addresses in conversation titles" aria-label="Mask email addresses in conversation titles" disabled>${eyeIcon}</button>
      <button id="open-settings" class="icon-button" type="button" title="Open AgentDeck settings" aria-label="Open AgentDeck settings">${gearIcon}</button>
    </div>
    <p id="refresh-feedback" class="muted feedback" role="status"></p>
    <p id="settings-feedback" class="muted feedback" role="status"></p>
    <p id="privacy-feedback" class="muted feedback" role="status"></p>
  </header>
  <nav role="tablist" aria-label="AgentDeck sections">
    <button id="tab-quotas" type="button" role="tab" aria-controls="quotas" aria-selected="true">Quotas</button>
    <button id="tab-live" type="button" role="tab" aria-controls="live" aria-selected="false" tabindex="-1">Live <span id="live-count" class="badge" hidden></span></button>
    <button id="tab-alerts" type="button" role="tab" aria-controls="alerts" aria-selected="false" tabindex="-1">Alerts</button>
    <button id="tab-relay" type="button" role="tab" aria-controls="relay" aria-selected="false" tabindex="-1">Relay <span id="relay-count" class="badge" aria-hidden="true" hidden></span></button>
  </nav>
  <main>
    <section id="quotas" role="tabpanel" aria-labelledby="tab-quotas">
      <div id="quota-overview">
        <header><h2>Quota usage</h2><div class="account-toolbar">
          <button id="toggle-percent-mode" class="dashboard-button" type="button" disabled>Show left instead</button>
          <button id="toggle-reorder-providers" class="dashboard-button" type="button" aria-pressed="false">Reorder</button>
          <button id="open-accounts" class="account-control" type="button" aria-controls="accounts-panel" aria-expanded="false">Accounts</button>
        </div></header>
        <p id="quota-display-feedback" class="muted feedback" role="status"></p>
        <p id="quota-card-refresh-feedback" class="muted feedback" role="status"></p>
        <div id="quota-cards" class="quota-cards">
        <section id="codex-quota" class="provider-group" data-provider-section="codex" aria-label="${PROVIDER_CATALOG.codex.name}">
          ${reorderBar('codex')}
          <div id="codex-opt-in" class="opt-in-notice" hidden>
            <p class="muted">ChatGPT reset grants are off. AgentDeck still reads local Codex session logs.</p>
            <div class="quota-card-actions">
              <button id="codex-grant-settings" type="button" class="dashboard-button">Codex grant settings</button>
            </div>
          </div>
          <div id="codex-cards" class="quota-card-list"></div>
        </section>
        <section id="claude-quota" class="provider-group" data-provider-section="claude" aria-label="${PROVIDER_CATALOG.claude.name}">
          ${reorderBar('claude')}
          <div id="claude-opt-in" class="opt-in-notice" hidden>
            <p class="muted">OAuth usage-limit requests are off. AgentDeck can still read the local Claude Code status line.</p>
            <div class="quota-card-actions">
              <button id="claude-usage-settings" type="button" class="dashboard-button">Claude usage settings</button>
            </div>
          </div>
          <div id="claude-cards" class="quota-card-list"></div>
        </section>
        <section id="copilot-quota" class="provider-group" data-provider-section="copilot" aria-label="${PROVIDER_CATALOG.copilot.name}" hidden>
          ${reorderBar('copilot')}
          <div id="copilot-cards" class="quota-card-list"></div>
        </section>
        <section id="antigravity-quota" class="provider-group" data-provider-section="antigravity" aria-label="${PROVIDER_CATALOG.antigravity.name}" hidden>
          ${reorderBar('antigravity')}
          <div id="antigravity-cards" class="quota-card-list"></div>
        </section>
        ${(['cursor', 'kimi'] as const).map(provider => `
          <section class="provider-section hook-provider-section" data-provider-section="${provider}" aria-labelledby="${provider}-hooks-heading">
            ${reorderBar(provider)}
            <div class="hook-provider-row">
              <span class="provider-badge" data-provider="${provider}" aria-hidden="true">${PROVIDER_CATALOG[provider].monogram}</span>
              <h3 id="${provider}-hooks-heading">${PROVIDER_CATALOG[provider].name}</h3>
              <span id="${provider}-activity" class="muted hook-provider-status" role="status">Checking user hooks…</span>
              <button id="${provider}-hook-setup" class="dashboard-button" type="button" aria-label="Open ${PROVIDER_CATALOG[provider].name} hook setup guide" hidden>Setup</button>
            </div>
          </section>`).join('')}
        </div>
        <p id="hook-setup-feedback" class="muted feedback" role="status"></p>
      </div>
      <section id="accounts-panel" aria-labelledby="accounts-heading" hidden>
        <header class="accounts-header"><h2 id="accounts-heading">Accounts</h2><button id="back-to-quotas" class="account-control" type="button">Back to Quotas</button></header>
        <div id="account-providers" class="filters" role="group" aria-label="Account provider">
          ${accountButtons}
        </div>
        <div class="account-toolbar">
          <button id="sign-in-codex" class="account-control" type="button">Add via OAuth…</button>
          <button id="sign-in-antigravity" class="account-control" type="button" hidden>Sign In With Another Account…</button>
          <button id="import-current" class="account-control" type="button">Import Current</button>
          <button id="import-legacy" class="account-control" type="button">Import Codex JSON…</button>
        </div>
        <p id="account-action-feedback" class="muted feedback" role="status"></p>
        <h3 id="saved-accounts-heading">Saved accounts</h3>
        <ul id="managed-accounts" class="session-list managed-accounts" aria-labelledby="saved-accounts-heading"></ul>
        <p id="account-details-feedback" class="muted feedback" role="status"></p>
        <form id="auto-switch" class="auto-switch">
          <fieldset id="auto-switch-fields" disabled>
            <legend>Auto-switch</legend>
            <label><input type="checkbox" id="policy-enabled" name="enabled"> Enable when quota is low</label>
            <label>Weekly quota left (%) <input type="number" id="policy-weeklyRemainingThreshold" name="weeklyRemainingThreshold" min="0" max="100" step="any" required></label>
            <label>5-hour quota left (%) <input type="number" id="policy-fiveHourRemainingThreshold" name="fiveHourRemainingThreshold" min="0" max="100" step="any" placeholder="Off"></label>
            <p class="muted">Set a threshold to 0 to ignore that window.</p>
            <label>Lock duration (minutes) <input type="number" id="policy-lockDurationMinutes" name="lockDurationMinutes" min="0" max="9007199254740991" step="1" required></label>
            <label id="codex-token-refresh-control" title="Refresh eligible inactive Codex sign-ins nearing expiry. Use this only when AgentDeck manages those sign-ins.">
              <input type="checkbox" id="policy-codexBackgroundTokenRefresh" name="codexBackgroundTokenRefresh"> Refresh inactive Codex tokens
            </label>
            <label id="codex-desktop-restart-control" title="After an account change, Auto asks the running desktop app to quit and reopens it after it exits.">Codex desktop restart
              <select id="policy-codexDesktopRestart" name="codexDesktopRestart">
                <option value="off">Off</option>
                <option value="manual" selected>Manual</option>
                <option value="auto">Auto</option>
              </select>
            </label>
            <button type="submit" class="account-control">Save Account Settings</button>
            <button id="account-lock" class="account-control" type="button" disabled>Lock Auto-Switch</button>
          </fieldset>
          <p id="account-lock-status" class="muted feedback" role="status"></p>
          <p id="auto-switch-feedback" class="muted feedback" role="status"></p>
        </form>
        <div id="account-backup-controls">
          <h3>Backups</h3>
          <button id="backup-current" class="account-control" type="button">Back Up Current</button>
          <div class="account-restore">
            <label for="account-backups">Saved backup</label>
            <select id="account-backups" disabled><option value="">No backups</option></select>
            <button id="restore-backup" class="account-control" type="button" disabled>Restore</button>
          </div>
        </div>
      </section>
    </section>
    <section id="live" role="tabpanel" aria-labelledby="tab-live" hidden>
      <header><h2>Sessions</h2><button type="button" id="title-settings" class="dashboard-button">Chat title settings</button></header>
      <div class="filters" id="live-filter" role="group" aria-label="Filter sessions by provider">
        <button type="button" data-provider="all" aria-pressed="true">All</button>
        ${liveButtons}
      </div>
      <div id="live-sessions">Reading local events…</div>
      <p id="live-feedback" class="muted feedback" role="status"></p>
      <p id="live-relay-feedback" class="muted feedback" role="status"></p>
    </section>
    <section id="alerts" role="tabpanel" aria-labelledby="tab-alerts" hidden>
      <h2>Notifications</h2>
      <form id="alert-settings" class="alert-settings">
        <label><input type="checkbox" name="desktopEnabled"> Desktop alerts</label>
        <label><input type="checkbox" name="muted"> Mute</label>
        <label><input type="checkbox" name="sound"> Sound</label>
        <label><input type="checkbox" name="suppressWhenEditorFocused"> Suppress popups while VS Code is focused</label>
        <label>Minimum turn duration (seconds) <input type="number" name="minimumDurationSeconds" min="0" max="3600" step="1" required></label>
        <fieldset>
          <legend>Alert categories</legend>
          <label><input type="checkbox" name="completion"> Completion</label>
          <label><input type="checkbox" name="input"> Input</label>
          <label><input type="checkbox" name="failure"> Failure</label>
          <label><input type="checkbox" name="quotaReset"> 5-hour and weekly quota resets</label>
          <label><input type="checkbox" name="lowQuota"> Low quota</label>
          <label><input type="checkbox" name="autoSwitch"> Automatic account switches</label>
          <label><input type="checkbox" name="relayJob"> Relay job outcomes</label>
        </fieldset>
        <p id="alert-feedback" class="muted feedback" role="status"></p>
      </form>
      <header class="history-heading"><h2>History</h2>
        <select id="alert-filter" aria-label="Filter alert history by category"><option value="all">All categories</option><option value="input">Input</option><option value="completion">Completion</option><option value="failure">Failure</option><option value="quotaReset">Quota resets</option><option value="lowQuota">Low quota</option><option value="autoSwitch">Automatic account switches</option><option value="relayJob">Relay job outcomes</option></select>
        <select id="alert-provider-filter" aria-label="Filter alert history by provider"><option value="all">All providers</option>${alertProviders}</select>
      </header>
      <div id="alert-history">Reading alert history…</div>
      <p id="alert-history-feedback" class="muted feedback" role="status"></p>
    </section>
    <section id="relay" role="tabpanel" aria-labelledby="tab-relay" hidden>
      <h2>MCP adapters</h2>
      <p id="relay-health-loading" class="muted" role="status">Checking local adapters…</p>
      <ul id="relay-health" class="relay-health" aria-label="MCP adapter health"></ul>
      <section id="relay-quota-advisory" class="relay-advisory" aria-label="Relay quota advisory" hidden>
        <p>Weekly quota is getting low. Check Accounts before starting heavy Relay work.</p>
        <ul id="relay-quota-list" aria-live="polite"></ul>
        <button id="relay-quota-accounts" class="dashboard-button" type="button">Open Accounts</button>
      </section>
      <h2>Durable jobs</h2>
      <p id="relay-status" class="muted" role="status">Reading local Relay jobs…</p>
      <p id="relay-feedback" class="muted feedback" role="status"></p>
      <ul id="relay-jobs" class="session-list"></ul>
    </section>
  </main>
  <footer class="dashboard-actions dashboard-footer">
    <time id="quota-updated" class="muted" hidden></time>
    <button id="copy-summary" class="footer-link" type="button">Copy summary</button>
    <button id="open-diagnostics" class="footer-link" type="button">Diagnostics</button>
    <p id="summary-feedback" class="muted feedback" role="status"></p>
    <p id="diagnostics-feedback" class="muted feedback" role="status"></p>
  </footer>
  </div>
  <section class="alert-strip" aria-label="Alert status">
    <button id="alert-strip-summary" type="button" aria-label="Open Alerts" aria-controls="alerts">Reading alert status…</button>
    <button id="alert-strip-toggle" class="dashboard-button" type="button" disabled>Mute alerts</button>
    <p id="alert-quick-feedback" class="muted feedback" role="status"></p>
  </section>
</body>
</html>`;
}
