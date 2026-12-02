(() => {
  const liveList = document.getElementById('live-sessions');
  const liveFeedback = document.getElementById('live-feedback');
  const liveFilter = document.getElementById('live-filter');
  const liveCount = document.getElementById('live-count');
  const cursorActivity = document.getElementById('cursor-activity');
  const kimiActivity = document.getElementById('kimi-activity');
  const historyList = document.getElementById('alert-history');
  const historyFilter = document.getElementById('alert-filter');
  const settingsForm = document.getElementById('alert-settings');
  const saveButton = document.getElementById('save-alerts');
  const feedback = document.getElementById('alert-feedback');
  const titleSettings = document.getElementById('title-settings');
  const providerNames = {
    codex: 'Codex', claude: 'Claude Code', cursor: 'Cursor', kimi: 'Kimi Code',
    antigravity: 'Antigravity', copilot: 'Copilot', shell: 'Shell',
  };
  const statusNames = {
    ready: 'Ready', active: 'Active', waiting: 'Needs input', finished: 'Finished',
    failed: 'Failed', interrupted: 'Interrupted', ended: 'Ended',
  };
  const eventNames = {
    sessionstart: 'Session started', sessionend: 'Session ended', userpromptsubmit: 'Prompt submitted', beforesubmitprompt: 'Prompt submitted',
    turnstarted: 'Turn started', preinvocation: 'Model invocation started',
    posttooluse: 'Tool finished', posttoolusefailure: 'Tool failed',
    permissionrequest: 'Approval requested', permissionresult: 'Approval resolved',
    subagentstart: 'Subagent started', subagentstop: 'Subagent stopped', stop: 'Turn ended',
    stopfailure: 'Turn failed', interrupt: 'Turn interrupted', notification: 'Notification received',
    fleetqueued: 'Job queued', fleetrunning: 'Job running', fleetcancelling: 'Job cancelling',
    fleetdone: 'Job finished', fleetfailed: 'Job failed', fleetcancelled: 'Job cancelled',
    fleettimedout: 'Job timed out', fleetrunnerlost: 'Job runner lost',
  };
  const outcomeNames = {
    disabled: 'Desktop alerts off', muted: 'Muted', focused: 'VS Code was focused', filtered: 'Category turned off', 'short-turn': 'Below minimum duration',
    queued: 'Queued', sending: 'Sending', sent: 'Sent to desktop', failed: 'Desktop delivery failed',
  };
  const changedSettings = new Set();
  let sessions = [];
  let history = [];
  let selectedProvider = 'all';
  let saving = false;
  let settingsLoaded = false;

  function textElement(tag, text, className) {
    const element = document.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    return element;
  }

  function timeElement(value) {
    const time = new Date(value);
    const element = textElement('time', time.toLocaleString());
    element.dateTime = value;
    return element;
  }

  function renderLive() {
    const opened = new Set([...liveList.querySelectorAll('details[open]')].map(item => item.dataset.session));
    const keyFor = (provider, id) => `${provider}:${id}`;
    const keyOf = row => keyFor(row.provider, row.sessionId);
    const parentKeyOf = row => row.parentSessionId && !row.detachedFromParent
      ? keyFor(row.parentProvider ?? row.provider, row.parentSessionId) : undefined;
    const allRows = new Map(sessions.map(row => [keyOf(row), row]));
    const keys = new Set();
    for (const row of sessions) {
      if (selectedProvider !== 'all' && row.provider !== selectedProvider) continue;
      let cursor = row;
      while (cursor && !keys.has(keyOf(cursor))) {
        keys.add(keyOf(cursor));
        cursor = allRows.get(parentKeyOf(cursor));
      }
    }
    const rows = sessions.filter(row => keys.has(keyOf(row)));
    const children = new Map();
    const roots = [];
    for (const row of rows) {
      const parentKey = parentKeyOf(row);
      if (parentKey && keys.has(parentKey)) {
        const entries = children.get(parentKey) ?? [];
        entries.push(row);
        children.set(parentKey, entries);
      } else roots.push(row);
    }

    const rendered = new Set();
    function group(row, list) {
      const key = keyFor(row.provider, row.sessionId);
      if (rendered.has(key)) return;
      rendered.add(key);
      const entry = document.createElement('li');
      entry.append(sessionCard(row, key, opened.has(key)));
      const nested = children.get(key);
      if (nested?.length) {
        const descendants = document.createElement('ul');
        descendants.className = 'session-list subagents';
        for (const child of nested) group(child, descendants);
        if (descendants.childElementCount) entry.append(descendants);
      }
      list.append(entry);
    }

    const active = sessions.filter(row => row.status === 'active' || row.status === 'waiting').length;
    liveCount.hidden = active === 0;
    liveCount.textContent = String(active);
    liveCount.setAttribute('aria-label', `${active} active or waiting sessions`);
    if (rows.length === 0) {
      liveList.textContent = selectedProvider === 'all' ? 'No recent agent or job activity.' : 'No recent activity for this provider.';
      return;
    }
    const list = document.createElement('ul');
    list.className = 'session-list';
    for (const row of roots) group(row, list);
    for (const row of rows) group(row, list);
    liveList.replaceChildren(list);
  }

  function sessionCard(row, key, open) {
    const details = document.createElement('details');
    details.className = 'session-card';
    details.open = open;
    details.dataset.session = key;
    const summary = document.createElement('summary');
    const provider = providerNames[row.provider] ?? row.provider;
    const isJob = row.source === 'fleet' || row.source === 'shell';
    const label = row.relayJobId || isJob ? `${provider} job` :
      row.parentSessionId || row.isSubagent ? `${provider} subagent` : provider;
    summary.append(textElement('strong', label));
    const name = row.displayTitle || row.projectLabel;
    if (name) {
      const title = textElement('span', name, 'session-title');
      title.title = name;
      summary.append(title);
    }
    const status = textElement('span', statusNames[row.status] ?? row.status, 'session-status');
    status.dataset.status = row.status;
    summary.append(status);
    if (row.detachedFromParent) {
      const parent = providerNames[row.parentProvider ?? row.provider];
      summary.append(textElement('span', `Detached from ${parent}`, 'session-status'));
    }
    if (row.contextPercent !== undefined) {
      const context = textElement('span', `Ctx ${Math.round(row.contextPercent)}%`, 'session-status');
      context.title = 'Context window used';
      summary.append(context);
    }
    const shortId = textElement('code', (isJob ? row.sessionId.slice(6) : row.sessionId).slice(0, 12), 'session-id');
    shortId.title = row.sessionId;
    summary.append(shortId);
    details.append(summary);

    const timeline = document.createElement('dl');
    timeline.append(textElement('dt', 'Last action'), eventDetail(row.last));
    const trail = row.trail ?? (row.previous ? [row.previous] : []);
    if (trail.length) timeline.append(textElement('dt', 'Before that'), ...trail.map(eventDetail));
    if (row.progress) {
      const { step, total } = row.progress;
      timeline.append(textElement('dt', 'Progress'), textElement('dd', total ? `${step} of ${total}` : `Step ${step}`));
    }
    if (row.heartbeatAt && row.status === 'active') {
      const heartbeat = document.createElement('dd');
      heartbeat.append(timeElement(row.heartbeatAt));
      timeline.append(textElement('dt', 'Last heartbeat'), heartbeat);
    }
    const started = document.createElement('dd');
    started.append(timeElement(row.startedAt));
    timeline.append(textElement('dt', 'Started'), started);
    if (row.projectLabel) timeline.append(textElement('dt', 'Project'), textElement('dd', row.projectLabel));
    details.append(timeline);
    if (row.dismissibleAt <= Date.now()) {
      const remove = textElement('button', 'Remove this row');
      remove.type = 'button';
      remove.addEventListener('click', () => {
        liveFeedback.hidden = true;
        vscode.postMessage({ type: 'live:dismissSession', provider: row.provider, sessionId: row.sessionId,
          lastOccurredAt: row.last.occurredAt });
      });
      details.append(remove);
    }
    return details;
  }

  function eventDetail(event) {
    const detail = textElement('dd', `${eventName(event)} · `);
    detail.append(timeElement(event.occurredAt));
    return detail;
  }

  function eventName(event) {
    const source = event.sourceEvent?.toLowerCase();
    if (source?.startsWith('fleet') && eventNames[source]) return eventNames[source];
    if (event.kind === 'account.switched') {
      const action = event.reason === 'auto' ? 'Automatically switched' : 'Switched';
      const from = event.fromAccountLabel ? ` from “${event.fromAccountLabel}”` : '';
      return `${action}${from} to “${event.toAccountLabel}”`;
    }
    if (event.kind === 'quota.reset' || event.kind === 'quota.low') {
      const period = event.window === 'five-hour' ? '5-hour' : 'Weekly';
      const pool = event.pool === 'gemini' ? 'Gemini' : event.pool === 'claude-gpt' ? 'Claude and GPT' : '';
      const window = pool ? `${pool} ${period}` : period;
      if (event.kind === 'quota.reset') return `${window} scheduled reset`;
      const remaining = Math.round((100 - event.usedPercent) * 10) / 10;
      return `${window} quota has ${remaining}% left`;
    }
    if (event.kind === 'agent.failed') return event.sourceEvent.toLowerCase() === 'subagentstop' ? 'Subagent failed' : 'Turn failed';
    if (event.kind === 'agent.interrupted') return event.sourceEvent.toLowerCase() === 'subagentstop' ? 'Subagent interrupted' : 'Turn interrupted';
    if (event.kind === 'agent.finished') return event.sourceEvent.toLowerCase() === 'subagentstop' ? 'Subagent finished' : 'Turn finished';
    return eventNames[event.sourceEvent.toLowerCase()] ?? event.sourceEvent;
  }

  function showProviderActivity(element, provider) {
    const rows = sessions.filter(row => row.provider === provider);
    const active = rows.filter(row => row.status === 'active' || row.status === 'waiting').length;
    const name = providerNames[provider];
    if (active) element.textContent = `${active} active ${name} ${active === 1 ? 'session' : 'sessions'}`;
    else if (rows.length) element.textContent = `Last activity ${new Date(rows[0].last.occurredAt).toLocaleString()}`;
    else element.textContent = `Waiting for ${name} hook activity.`;
  }

  function renderHistory() {
    const selected = historyFilter.value;
    const records = history.filter(record => selected === 'all' || selected === record.category);
    if (!records.length) {
      historyList.textContent = selected === 'all' ? 'No alerts recorded.' : 'No alerts in this category.';
      return;
    }
    const list = document.createElement('ul');
    list.className = 'alert-list';
    for (const record of records) {
      const { event } = record;
      const item = document.createElement('li');
      const action = event.kind === 'agent.idle' ? 'Possible idle session' : eventName(event);
      const name = providerNames[event.provider] ?? event.provider;
      const account = (event.kind === 'quota.reset' || event.kind === 'quota.low') && event.accountLabel ? ` (${event.accountLabel})` : '';
      item.append(textElement('strong', `${name}${account} · ${action}`));
      const meta = textElement('div', `${outcomeNames[record.delivery] ?? record.delivery} · `, 'muted');
      meta.append(timeElement(event.occurredAt));
      item.append(meta);
      list.append(item);
    }
    historyList.replaceChildren(list);
  }

  function showSettings(settings) {
    settingsLoaded = true;
    for (const [name, value] of Object.entries(settings)) {
      const field = settingsForm.elements.namedItem(name);
      if (!field || changedSettings.has(name)) continue;
      if (field.type === 'checkbox') field.checked = value;
      else field.value = value;
    }
    saveButton.disabled = saving || changedSettings.size === 0;
  }

  liveFilter.addEventListener('click', event => {
    const selected = event.target.closest('button[data-provider]');
    if (!selected) return;
    selectedProvider = selected.dataset.provider;
    for (const button of liveFilter.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button === selected));
    renderLive();
  });
  titleSettings.addEventListener('click', () => vscode.postMessage('title-settings'));
  historyFilter.addEventListener('change', renderHistory);
  settingsForm.addEventListener('input', event => {
    if (!settingsLoaded || saving) return;
    changedSettings.add(event.target.name);
    feedback.textContent = '';
    saveButton.disabled = false;
  });
  settingsForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!settingsLoaded || saving || changedSettings.size === 0) return;
    const settings = {};
    for (const name of changedSettings) {
      const input = settingsForm.elements.namedItem(name);
      settings[name] = input.type === 'checkbox' ? input.checked : input.valueAsNumber;
    }
    saving = true;
    saveButton.disabled = true;
    for (const field of settingsForm.querySelectorAll('input')) field.disabled = true;
    vscode.postMessage({ type: 'save-alert-settings', settings });
  });

  window.addEventListener('message', ({ data }) => {
    if (data?.type === 'live') {
      sessions = data.rows;
      renderLive();
      showProviderActivity(cursorActivity, 'cursor');
      showProviderActivity(kimiActivity, 'kimi');
    } else if (data?.type === 'live-dismiss-error') {
      liveFeedback.textContent = 'Could not remove the session row.';
      liveFeedback.hidden = false;
    } else if (data?.type === 'clear-titles') {
      sessions = sessions.map(({ displayTitle, ...row }) => row);
      renderLive();
    } else if (data?.type === 'alerts') {
      history = data.snapshot.history;
      showSettings(data.snapshot.settings);
      renderHistory();
    } else if (data?.type === 'alert-settings-saved' || data?.type === 'alert-settings-error') {
      saving = false;
      for (const field of settingsForm.querySelectorAll('input')) field.disabled = false;
      if (data.type === 'alert-settings-saved') {
        changedSettings.clear();
        showSettings(data.settings);
        feedback.textContent = 'Saved.';
      } else {
        saveButton.disabled = false;
        feedback.textContent = 'Could not save alert settings.';
      }
    } else if (data?.type === 'live-error') {
      liveList.textContent = 'Could not read local events.';
    } else if (data?.type === 'alerts-error') {
      historyList.textContent = 'Could not read alert history.';
    }
  });
})();
