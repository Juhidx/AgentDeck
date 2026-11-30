const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { setTimeout } = require('node:timers/promises');
const vscode = require('vscode');

exports.run = async function () {
  const extension = vscode.extensions.getExtension('juhidx.agentdeck');
  assert.ok(extension, 'AgentDeck should be installed in the test host');
  await extension.activate();
  assert.equal(extension.isActive, true);

  const snapshot = await vscode.commands.executeCommand('agentDeck.refresh');
  assert.equal(snapshot.status, 'available');
  assert.equal(snapshot.windows[0].usedPercent, 42);
  const messages = [];
  let restoreActivity;
  if (process.env.AGENTDECK_SMOKE_ACTIVITY === '1') {
    const { ActivityPanel } = loadedModule(extension, 'dist', 'extension', 'activity.js');
    const setVisible = ActivityPanel.prototype.setVisible;
    const wrapped = new WeakSet();
    ActivityPanel.prototype.setVisible = function (visible) {
      if (visible && !wrapped.has(this)) {
        wrapped.add(this);
        const send = this.send;
        this.send = message => { messages.push(message); send(message); };
      }
      setVisible.call(this, visible);
      if (visible) this.selectTab('alerts');
    };
    restoreActivity = () => { ActivityPanel.prototype.setVisible = setVisible; };
  }
  await vscode.commands.executeCommand('agentDeck.open');
  console.log('AgentDeck extension activation, quota refresh, and dashboard command passed.');

  if (restoreActivity) {
    try {
      for (let attempt = 0; attempt < 40; attempt++) {
        if (messages.some(message => message.type === 'live') && messages.some(message => message.type === 'alerts')) break;
        await setTimeout(150);
      }
      const live = messages.find(message => message.type === 'live');
      const alerts = messages.find(message => message.type === 'alerts');
      assert.ok(live?.rows.some(row => row.sessionId === 'view-smoke' && row.status === 'finished'));
      assert.ok(alerts?.snapshot.history.some(record => record.event.sessionId === 'view-smoke'));
      console.log('AgentDeck webview received Live sessions and Alerts history from the packaged runtime.');
    } finally {
      restoreActivity();
    }
  }

  const quotaCache = loadedModule(extension, 'dist', 'runtime', 'quota-cache.js');
  const original = quotaCache.sharedCodexQuotas;
  try {
    quotaCache.sharedCodexQuotas = async () => { throw new Error('Simulated quota failure'); };
    assert.deepEqual(await vscode.commands.executeCommand('agentDeck.refresh'), { provider: 'codex', status: 'unreadable' });
  } finally {
    quotaCache.sharedCodexQuotas = original;
  }
  const recovered = await vscode.commands.executeCommand('agentDeck.refresh');
  assert.equal(recovered.windows[0].usedPercent, 42);
  console.log('AgentDeck published a refresh failure and recovered on retry.');

  if (process.env.AGENTDECK_SMOKE_SYNC === '1') {
    const pointer = join(process.env.AGENTDECK_HOME, 'runtime', 'current.json');
    for (let attempt = 0; attempt < 30; attempt++) {
      const installed = JSON.parse(await readFile(pointer, 'utf8'));
      if (installed.version === extension.packageJSON.version) {
        console.log('AgentDeck activation synchronized the installed runtime.');
        return;
      }
      await setTimeout(200);
    }
    assert.fail('VS Code did not synchronize the installed runtime');
  }
};

function loadedModule(extension, ...parts) {
  const cachePath = join(extension.extensionPath, ...parts).toLowerCase();
  const loaded = Object.values(require.cache).find(entry => entry.filename.toLowerCase() === cachePath);
  assert.ok(loaded, `Find the module instance loaded by the extension host: ${parts.join('/')}`);
  return loaded.exports;
}
