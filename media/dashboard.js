const vscode = acquireVsCodeApi();
const tabs = [...document.querySelectorAll('[role="tab"]')];
const quotaReading = document.getElementById('quota-reading');
const refresh = document.getElementById('refresh');

function selectTab(selected, focus = false) {
  for (const tab of tabs) {
    const active = tab === selected;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !active;
  }
  if (focus) selected.focus();
  vscode.setState({ selectedTab: selected.id });
  vscode.postMessage({ type: 'select-tab', tab: selected.getAttribute('aria-controls') });
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', event => {
    const target = {
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (!Number.isInteger(target)) return;
    event.preventDefault();
    selectTab(tabs[target], true);
  });
}

function describeDuration(window) {
  if (window.durationMinutes === null) return window.kind === 'primary' ? 'Primary limit' : 'Secondary limit';
  const units = [[10080, 'week'], [1440, 'day'], [60, 'hour'], [1, 'minute']];
  for (const [minutes, label] of units) {
    if (window.durationMinutes % minutes === 0) {
      const amount = window.durationMinutes / minutes;
      return `${amount} ${label}${amount === 1 ? '' : 's'}`;
    }
  }
  return `${window.durationMinutes} minutes`;
}

function renderWindow(window) {
  const reset = window.resetsAt ? new Date(window.resetsAt) : null;
  const resetDue = reset !== null && reset.getTime() <= Date.now();
  const group = document.createElement('div');
  group.className = 'quota';

  const label = document.createElement('div');
  label.className = 'quota-label';
  const period = document.createElement('span');
  period.textContent = describeDuration(window);
  const usage = document.createElement('strong');
  usage.textContent = resetDue ? 'Reset due' : `${Math.round(window.usedPercent)}% used`;
  label.append(period, usage);

  group.append(label);
  if (!resetDue) {
    const progress = document.createElement('progress');
    progress.value = window.usedPercent;
    progress.max = 100;
    progress.setAttribute('aria-label', `${period.textContent} usage`);
    group.append(progress);
  }

  if (reset) {
    const description = document.createElement('p');
    description.className = 'muted';
    description.textContent = `${resetDue ? 'Scheduled reset was' : 'Resets'} ${reset.toLocaleString()}`;
    group.append(description);
  }

  return group;
}

window.addEventListener('message', ({ data: snapshot }) => {
  if (!snapshot || snapshot.provider !== 'codex') return;
  refresh.disabled = false;
  if (snapshot.status !== 'available') {
    quotaReading.textContent = snapshot.status === 'unreadable'
      ? 'Codex session logs could not be read.'
      : 'No quota reading found in recent Codex session logs.';
    return;
  }

  const observed = document.createElement('p');
  observed.className = 'muted';
  observed.textContent = `Recorded ${new Date(snapshot.observedAt).toLocaleString()}`;
  quotaReading.replaceChildren(...snapshot.windows.map(renderWindow), observed);
});

refresh.addEventListener('click', () => {
  refresh.disabled = true;
  vscode.postMessage('refresh');
});

selectTab(tabs.find(tab => tab.id === vscode.getState()?.selectedTab) ?? tabs[0]);
vscode.postMessage('ready');
