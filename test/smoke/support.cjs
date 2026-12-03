const assert = require('node:assert/strict');
const { join } = require('node:path');
const vscode = require('vscode');

function moduleAt(extension, ...parts) {
  return require(join(extension.extensionPath, 'dist', ...parts));
}

async function refreshProfiles() {
  const cards = await vscode.commands.executeCommand('agentDeck.refreshAll');
  assert.ok(Array.isArray(cards));
  return Object.fromEntries(cards.filter(card => card.accountId === 'default').map(card => {
    const { schemaVersion, accountId, accountLabel, isActive, ...snapshot } = card;
    assert.equal(schemaVersion, 1);
    return [snapshot.provider, snapshot];
  }));
}

module.exports = { moduleAt, refreshProfiles };
