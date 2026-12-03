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
  const providerMonograms = { codex: 'CX', claude: 'CC', cursor: 'CR', kimi: 'KM', antigravity: 'AG', copilot: 'CP', shell: 'SH' };
  const workerOrigins = { relay: 'MCP Relay', subagent: 'Subagent', swarm: 'Swarm' };
  const statusNames = {
    ready: 'Ready', active: 'Active', waiting: 'Needs input', finished: 'Finished',
    failed: 'Failed', interrupted: 'Interrupted', ended: 'Ended',
  };
  const eventNames = {
    sessionstart: 'Session started', sessionend: 'Session ended', userpromptsubmit: 'Prompt submitted', beforesubmitprompt: 'Prompt submitted',
    turnstarted: 'Turn started', preinvocation: 'Model invocation started',
    postinvocation: 'Model responded',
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
  const disclosures = new Map();
  const terminalStatuses = new Set(['finished', 'failed', 'interrupted', 'ended']);
  let sessions = [];
  let liveTree = [];
  let history = [];
  let selectedProvider = 'all';
  let nextDismissibleAt = Infinity;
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
    const activeElement = document.activeElement;
    const focusedDisclosure = liveList.contains(activeElement) ? activeElement.closest('details[data-disclosure]') : undefined;
    const focusedKey = focusedDisclosure?.dataset.disclosure;
    const focusedTag = activeElement?.tagName;
    for (const item of liveList.querySelectorAll('details[data-disclosure]')) {
      disclosures.set(item.dataset.disclosure, item.open);
    }
    const rows = new Map(sessions.map(row => [`${row.provider}:${row.sessionId}`, row]));
    for (const id of disclosures.keys()) {
      if (!rows.has(id.slice(id.indexOf(':') + 1))) disclosures.delete(id);
    }
    function visibleBranch(node, includeChildren = selectedProvider === 'all') {
      const row = rows.get(node.key);
      if (!row) return;
      const matches = includeChildren || row.provider === selectedProvider;
      const workers = node.children.map(child => visibleBranch(child, matches)).filter(Boolean);
      if (matches || workers.length) return { ...node, row, workers, summary: workerSummary(workers) };
    }
    const roots = liveTree.map(node => visibleBranch(node)).filter(Boolean);
    const now = Date.now();
    nextDismissibleAt = sessions.reduce((next, row) => row.dismissibleAt > now ? Math.min(next, row.dismissibleAt) : next, Infinity);

    const active = sessions.filter(isWorking).length;
    liveCount.hidden = active === 0;
    liveCount.textContent = String(active);
    liveCount.setAttribute('aria-label', `${active} active or waiting sessions`);
    if (roots.length === 0) {
      liveList.textContent = selectedProvider === 'all' ? 'No recent agent or job activity.' : 'No recent activity for this provider.';
    } else {
      liveList.replaceChildren(sessionList(roots));
    }
    if (focusedKey) {
      const details = [...liveList.querySelectorAll('details[data-disclosure]')]
        .find(item => item.dataset.disclosure === focusedKey);
      const control = details && [...details.children].find(child => child.tagName === focusedTag);
      (control ?? details?.firstElementChild ?? liveFilter.querySelector('[aria-pressed="true"]'))?.focus({ preventScroll: true });
    }
  }

  function isWorking(row) {
    return row.status === 'active' || row.status === 'waiting';
  }

  function workerSummary(workers) {
    const summary = { running: 0, waiting: 0, ready: 0, done: 0, failed: 0, providers: new Map(), latest: undefined };
    const pending = [...workers];
    while (pending.length) {
      const { row, workers: children } = pending.pop();
      pending.push(...children);
      if (isWorking(row)) {
        summary[row.status === 'active' ? 'running' : 'waiting']++;
        summary.providers.set(row.provider, (summary.providers.get(row.provider) ?? 0) + 1);
        if (!summary.latest || row.last.occurredAt > summary.latest.occurredAt) summary.latest = row.last;
      } else if (row.status === 'ready') summary.ready++;
      else if (row.status === 'failed') summary.failed++;
      else summary.done++;
    }
    return summary;
  }

  function countsLabel(summary) {
    return ['running', 'waiting', 'ready', 'done', 'failed']
      .filter(status => summary[status]).map(status => `${summary[status]} ${status}`).join(' · ');
  }

  function sessionList(branches, nested = false) {
    const list = document.createElement('ul');
    list.className = 'session-list';
    for (const branch of branches) {
      const entry = document.createElement('li');
      entry.append(sessionCard(branch, nested));
      list.append(entry);
    }
    return list;
  }

  function disclosure(key, defaultOpen, className) {
    const details = document.createElement('details');
    details.className = className;
    details.open = disclosures.get(key) ?? defaultOpen;
    details.dataset.disclosure = key;
    return details;
  }

  function providerPill(provider, count = 1) {
    const monogram = providerMonograms[provider] ?? provider;
    const pill = textElement('span', count > 1 ? `${monogram} ×${count}` : monogram, 'worker-provider');
    pill.title = providerNames[provider] ?? provider;
    return pill;
  }

  function workerPreview(summary) {
    const strip = textElement('span', '↳', 'worker-preview');
    strip.append(textElement('strong', countsLabel(summary)));
    for (const [provider, count] of summary.providers) strip.append(providerPill(provider, count));
    if (summary.latest) strip.append(textElement('span', eventName(summary.latest), 'worker-action'));
    return strip;
  }

  function workerPanel({ key, workers, summary }) {
    const group = disclosure(`workers:${key}`, true, 'worker-group');
    group.append(textElement('summary', `Workers · ${countsLabel(summary)}`));
    const box = document.createElement('div');
    box.className = 'worker-rail';
    const rank = branch => isWorking(branch.row) ? 0
      : branch.summary.latest || !terminalStatuses.has(branch.row.status) ? 1 : 2;
    const sorted = [...workers].sort((a, b) => rank(a) - rank(b) ||
      b.row.last.occurredAt.localeCompare(a.row.last.occurredAt) || a.key.localeCompare(b.key));
    const completed = sorted.filter(branch => rank(branch) === 2);
    const folded = completed.slice(3);
    box.append(sessionList(sorted.slice(0, sorted.length - folded.length), true));
    if (folded.length) {
      const more = disclosure(`completed:${key}`, false, 'completed-workers');
      more.append(textElement('summary', `Show ${folded.length} more completed`), sessionList(folded, true));
      box.append(more);
    }
    group.append(box);
    return group;
  }

  function sessionCard(branch, nested) {
    const { row, key, workers, summary: workerCounts, viaProvider } = branch;
    const details = disclosure(`session:${key}`, false, nested ? 'session-card worker-card' : 'session-card');
    details.dataset.session = key;
    details.dataset.status = row.status;
    const summary = document.createElement('summary');
    const provider = providerNames[row.provider] ?? row.provider;
    const isJob = row.source === 'fleet' || row.source === 'shell';
    const label = row.relayJobId || isJob ? `${provider} job` : row.origin === 'swarm' ? `${provider} worker` :
      row.parentSessionId || row.isSubagent ? `${provider} subagent` : provider;
    if (nested) summary.append(providerPill(row.provider));
    summary.append(textElement('strong', label));
    const name = row.displayTitle || row.projectLabel;
    if (name) {
      const title = textElement('span', name, 'session-title');
      title.title = name;
      summary.append(title);
    }
    const statusText = nested && row.status === 'active' ? 'Running' : statusNames[row.status] ?? row.status;
    const status = textElement('span', statusText, 'session-status');
    status.dataset.status = row.status;
    summary.append(status);
    if (nested) {
      const origin = workerOrigins[row.origin] ?? (row.relayJobId ? workerOrigins.relay :
        row.parentSessionId || row.isSubagent ? workerOrigins.subagent : undefined);
      if (origin) summary.append(textElement('span', origin, 'worker-tag'));
      if (viaProvider) summary.append(textElement('span', `via ${providerNames[viaProvider] ?? viaProvider}`, 'worker-tag'));
      const end = terminalStatuses.has(row.status) ? Date.parse(row.last.occurredAt) : Date.now();
      const started = Date.parse(row.startedAt);
      const elapsed = textElement('time', durationLabel(end - started), 'worker-elapsed');
      if (isWorking(row)) elapsed.dataset.runningSince = String(started);
      summary.append(elapsed, textElement('span', eventName(row.last), 'worker-action'));
    }
    if (row.detachedFromParent) {
      const parent = row.parentProvider ?? row.provider;
      summary.append(textElement('span', `Detached from ${providerNames[parent] ?? parent}`, 'session-status'));
    }
    if (row.contextPercent !== undefined) {
      const context = textElement('span', `Ctx ${Math.round(row.contextPercent)}%`, 'session-status');
      context.title = 'Context window used';
      summary.append(context);
    }
    if (row.accountLabel) {
      const account = textElement('span', row.accountLabel, 'badge');
      account.title = `Account ${row.accountLabel}`;
      summary.append(account);
    }
    const shortId = textElement('code', (isJob ? row.sessionId.slice(6) : row.sessionId).slice(0, 12), 'session-id');
    shortId.title = row.sessionId;
    summary.append(shortId);
    if (workers.length) summary.append(workerPreview(workerCounts));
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
    if (workers.length) details.append(workerPanel(branch));
    if (row.dismissibleAt <= Date.now()) {
      const remove = textElement('button', 'Remove this row', 'live-control');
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

  function durationLabel(milliseconds) {
    const seconds = Math.max(0, Math.floor(milliseconds / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  }

  window.setInterval(() => {
    if (document.hidden || liveList.closest('[hidden]')) return;
    if (Date.now() >= nextDismissibleAt) renderLive();
    for (const elapsed of liveList.querySelectorAll('time[data-running-since]')) {
      elapsed.textContent = durationLabel(Date.now() - Number(elapsed.dataset.runningSince));
    }
  }, 1000);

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
    liveFeedback.hidden = true;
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
      liveFeedback.hidden = true;
      sessions = data.rows;
      liveTree = data.tree;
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
