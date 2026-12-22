const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseAnalyticsOpenTarget, parseAnalyticsWebviewMessage, parseWebviewMessage } = require('../dist/shared/rpc');
const { RuntimeError } = require('../dist/runtime/files');
const { errorFeedback } = require('../dist/extension/ui-feedback');

test('Explorer navigation validates provider, account and tab together', () => {
  assert.deepEqual(parseAnalyticsOpenTarget({}), {});
  const target = { provider: 'claude', accountId: 'acct_fixture', tab: 'projects' };
  assert.deepEqual(parseAnalyticsOpenTarget(target), target);
  for (const input of [null, { provider: 'shell' }, { accountId: 'acct_fixture' },
    { ...target, provider: 'copilot' }, { ...target, accountId: '../private' }, { ...target, tab: 'relay' },
    { ...target, path: '../private' }]) {
    assert.equal(parseAnalyticsOpenTarget(input), undefined);
  }
  const sidebar = { type: 'ui:openAnalytics', ...target };
  assert.equal(parseAnalyticsWebviewMessage(sidebar), undefined);
  assert.deepEqual(parseWebviewMessage(sidebar), sidebar);
  assert.equal(parseWebviewMessage({ ...sidebar, accountId: '../private' }), undefined);
});

test('Explorer backup scope requires an explicit project key or an unscoped overall request', () => {
  const project = { type: 'analytics:exportBackup', scope: 'project', projectKey: 'folder:AgentDeck' };
  const overall = { type: 'analytics:exportBackup', scope: 'overall' };
  for (const request of [project, overall]) assert.deepEqual(parseAnalyticsWebviewMessage(request), request);
  for (const request of [{ ...overall, scope: 'project' }, { ...project, projectKey: '../escape' },
    { ...project, projectKey: '' }, { ...project, scope: 'overall' }]) {
    assert.equal(parseAnalyticsWebviewMessage(request), undefined);
  }
});

test('Explorer actions validate selections, identifiers and maintenance requests', () => {
  const conversation = { type: 'analytics:openConversation', provider: 'codex', sessionKey: 'b'.repeat(64) };
  const claudeConversation = { ...conversation, provider: 'claude', sessionKey: 'b'.repeat(32) };
  const resume = { type: 'analytics:resumeSession', provider: 'claude',
    sessionKey: 'c'.repeat(32), target: 'cli' };
  const refresh = { type: 'analytics:refresh', provider: 'codex', force: false };
  const maintain = { type: 'analytics:dataAction', action: 'rebuildIndex', provider: 'claude' };
  const account = { type: 'analytics:selectAccount', provider: 'claude', accountId: 'all' };
  const ready = { type: 'analytics:ready' };
  for (const message of [conversation, claudeConversation, resume, refresh, maintain, account, ready,
    { type: 'analytics:cancelIndexing' }, { type: 'analytics:selectProvider', provider: 'copilot' },
    { type: 'analytics:selectTab', tab: 'allTime' }, { type: 'analytics:refreshPricing' },
    { type: 'analytics:sendAdvice', sealId: 'a'.repeat(32) },
    { type: 'analytics:saveExport', previewId: 'b'.repeat(32) },
    { type: 'analytics:publishGitHub', previewId: 'a'.repeat(32), owner: 'octocat', repo: 'profile', branch: 'main', path: 'agentdeck/heatmap.svg' }]) {
    assert.deepEqual(parseAnalyticsWebviewMessage(message), message);
    assert.equal(parseWebviewMessage(message), undefined);
  }
  for (const message of [null, [], { ...ready, logPath: '../private' },
    { ...conversation, sessionKey: '../transcript.jsonl' }, { ...conversation, provider: 'compare' },
    { ...claudeConversation, sessionKey: conversation.sessionKey }, { ...claudeConversation, path: '../private' },
    { ...resume, sessionKey: '--help' }, { ...resume, provider: 'codex' }, { ...resume, target: 'shell' },
    { ...resume, sessionId: '00000000-0000-4000-8000-000000000001' }, { ...resume, cwd: '../elsewhere' },
    { ...refresh, force: 'true' }, { ...refresh, provider: null }, { ...maintain, confirmed: true },
    { ...maintain, action: 'deleteSources' }, { ...account, accountId: '../private' },
    { type: 'analytics:cancelIndexing', force: true }, { type: 'analytics:selectTab', tab: 'relay' },
    { type: 'analytics:publishGitHub', previewId: 'not-hex', owner: 'o', repo: 'r', branch: 'main', path: 'h.svg' },
    { type: 'analytics:publishGitHub', previewId: 'a'.repeat(32), owner: 'o', repo: 'r', branch: 'main', path: '../escape.svg' }]) {
    assert.equal(parseAnalyticsWebviewMessage(message), undefined);
  }
});

test('Explorer preference patches reject a whole message when any field is invalid', () => {
  const patch = { timeZone: 'Europe/Helsinki', displayCurrency: 'EUR', compactNumbers: false, costDecimals: 4,
    advice: { model: 'test-model', maxTokens: 1024, baseUrl: 'https://example.test/v1' },
    customModelPricingJson: '{"model*":{"input":1,"output":2}}' };
  const type = 'analytics:patchPreferences';
  assert.deepEqual(parseAnalyticsWebviewMessage({ type, patch }), { type, patch });
  for (const invalid of [{}, null, { schemaVersion: 1 }, { compactNumbers: true, costDecimals: 0 },
    { timeZone: 'fictional' }, { displayCurrency: 'KRW' }, { advice: { enabled: true, apiKey: 'fixture' } },
    { advice: {} }, { advice: { maxTokens: 8193 } }, { advice: { baseUrl: 'http://example.test' } },
    { advice: { baseUrl: 'https://user:pass@example.test' } }, { customModelPricingJson: '[]' },
    { customModelPricingJson: '{"model":{"input":-1,"output":2}}' },
    { customModelPricingJson: ' '.repeat(16 * 1024 + 1) }]) {
    assert.equal(parseAnalyticsWebviewMessage({ type, patch: invalid }), undefined);
  }
});

test('sidebar requests use a discriminator and validate payloads before dispatch', () => {
  const ready = { type: 'ready' };
  const patch = { type: 'alerts:patchSettings', requestId: '00000000-0000-4000-8000-000000000001' };
  assert.deepEqual(parseWebviewMessage(ready), ready);
  assert.deepEqual(parseWebviewMessage({ ...ready, tab: 'live' }), { ...ready, tab: 'live' });
  const openSettings = { type: 'ui:openSettings' };
  assert.deepEqual(parseWebviewMessage(openSettings), openSettings);
  assert.deepEqual(parseWebviewMessage({ ...openSettings, query: '  quota  ' }), { ...openSettings, query: 'quota' });
  for (const message of ['ready', 'copilot-sign-in', null, [], { provider: 'codex' },
    { ...openSettings, query: '@ext:another.extension' }, { ...openSettings, query: 1 },
    { type: 'ready', tab: 'unknown' },
    { type: 'tab:select', tab: 'analytics' }, { ...patch, patch: { sound: 1 } },
    { ...patch, patch: { minimumDurationSeconds: 3601 } },
    { ...patch, patch: { relayJob: 'true' } }, { ...patch, patch: { sound: true, relayJob: false } },
    { ...patch, patch: {} }, { ...patch, requestId: 'stale', patch: { sound: false } }]) {
    assert.equal(parseWebviewMessage(message), undefined);
  }
  const settings = { ...patch, patch: { minimumDurationSeconds: 5 } };
  assert.deepEqual(parseWebviewMessage(settings), settings);
  const refresh = { type: 'quotas:refresh' };
  for (const scope of [{}, { provider: 'copilot' }, { provider: 'codex', accountId: 'acct_fixture' }]) {
    assert.deepEqual(parseWebviewMessage({ ...refresh, ...scope }), { ...refresh, ...scope });
  }
  for (const scope of [{ provider: 'cursor' }, { accountId: 'acct_fixture' },
    { provider: 'copilot', accountId: 'acct_fixture' }, { provider: 'codex', accountId: '../private' }]) {
    assert.equal(parseWebviewMessage({ ...refresh, ...scope }), undefined);
  }
  const snooze = { type: 'alerts:toggleSnooze' };
  assert.deepEqual(parseWebviewMessage(snooze), snooze);
  assert.deepEqual(parseWebviewMessage({ ...snooze, minutes: 30 }), { ...snooze, minutes: 30 });
  assert.deepEqual(parseWebviewMessage({ ...snooze, indefinite: true }), { ...snooze, indefinite: true });
  assert.equal(parseWebviewMessage({ ...snooze, indefinite: true, minutes: 30 }), undefined);
  assert.equal(parseWebviewMessage({ ...snooze, indefinite: 'true' }), undefined);
  for (const minutes of [0, -1, 0.5, '30', null, Infinity]) {
    assert.equal(parseWebviewMessage({ ...snooze, minutes }), undefined);
  }

  const dismiss = { type: 'live:dismissSession', provider: 'shell', sessionId: 'fleet:one', lastOccurredAt: '2026-12-01T10:00:00Z' };
  assert.deepEqual(parseWebviewMessage(dismiss), dismiss);

  assert.deepEqual(parseWebviewMessage({ type: 'ui:setProviderOrder', order: ['antigravity', 'codex'] }), {
    type: 'ui:setProviderOrder',
    order: ['antigravity', 'codex', 'claude', 'copilot', 'cursor', 'kimi'],
  });
  for (const order of [[], ['unknown'], ['shell'], 'codex', null]) {
    assert.equal(parseWebviewMessage({ type: 'ui:setProviderOrder', order }), undefined);
  }
  const cancel = { type: 'relay:cancel', jobId: 'c'.repeat(16), cancelId: 'd'.repeat(16) };
  assert.deepEqual(parseWebviewMessage(cancel), cancel);
  assert.equal(parseWebviewMessage({ ...cancel, jobId: '../job' }), undefined);
  assert.equal(parseWebviewMessage({ ...cancel, cancelId: null }), undefined);
  assert.equal(parseWebviewMessage({ ...cancel, workspace: '/another/workspace' }), undefined);
  const recover = { type: 'relay:recover', jobId: cancel.jobId, recoverId: '1'.repeat(16) };
  assert.deepEqual(parseWebviewMessage(recover), recover);
  assert.equal(parseWebviewMessage({ ...recover, recoverId: null }), undefined);
  assert.equal(parseWebviewMessage({ ...recover, workspace: '/another/workspace' }), undefined);
  const logs = { type: 'relay:logs', jobId: cancel.jobId, logsId: 'f'.repeat(16) };
  assert.deepEqual(parseWebviewMessage(logs), logs);
  assert.equal(parseWebviewMessage({ ...logs, path: '../stdout.log' }), undefined);
  const review = { type: 'relay:review', jobId: cancel.jobId, reviewId: 'e'.repeat(16) };
  assert.deepEqual(parseWebviewMessage(review), review);
  assert.equal(parseWebviewMessage({ ...review, stageId: 'f'.repeat(16) }), undefined);
  const apply = { ...review, type: 'relay:apply' };
  assert.deepEqual(parseWebviewMessage(apply), apply);
  assert.equal(parseWebviewMessage({ ...apply, deleteFiles: ['old.txt'] }), undefined);
  const abandon = { ...review, type: 'relay:abandon' };
  assert.deepEqual(parseWebviewMessage(abandon), abandon);
  assert.equal(parseWebviewMessage({ ...abandon, workspace: '/another/workspace' }), undefined);
  for (const update of [{ provider: 'constructor' }, { sessionId: 'private/path' }, { lastOccurredAt: 'recently' }]) {
    assert.equal(parseWebviewMessage({ ...dismiss, ...update }), undefined);
  }
});

test('account RPC projection protects provider scope and drops extra fields', () => {
  const read = { type: 'accounts:read', provider: 'codex', requestId: '00000000-0000-4000-8000-000000000001' };
  assert.deepEqual(parseWebviewMessage({ ...read, label: 'ignore' }), read);
  assert.equal(parseWebviewMessage({ ...read, requestId: '-'.repeat(36) }), undefined);
  const policy = { type: 'accounts:patchPolicy', provider: 'claude',
    settings: { enabled: true, weeklyRemainingThreshold: 5, fiveHourRemainingThreshold: null, lockDurationMinutes: 30 } };
  assert.deepEqual(parseWebviewMessage(policy), policy);
  assert.equal(parseWebviewMessage({ ...policy, settings: { ...policy.settings, codexBackgroundTokenRefresh: true } }), undefined);
  assert.equal(parseWebviewMessage({ type: 'accounts:action', provider: 'antigravity', action: 'backup' }), undefined);
  const restore = { type: 'accounts:action', provider: 'codex', action: 'restore', backupId: '20260228T210000Z-000000000001' };
  assert.deepEqual(parseWebviewMessage(restore), restore);
  assert.equal(parseWebviewMessage({ ...restore, backupId: '20260230T210000Z-000000000001' }), undefined);
});

test('feedback carries safe runtime detail and error codes without filesystem paths', () => {
  const path = String.raw`C:\Users\fixture\private\alerts.json`;
  const osError = Object.assign(new Error(`Access denied to ${path}`), { code: 'EACCES' });
  const expected = { type: 'ui:feedback', scope: 'alerts:settings', level: 'error', message: 'Save failed.', code: 'EACCES' };
  assert.deepEqual(errorFeedback('alerts:settings', 'Save failed.', osError), expected);
  assert.equal(errorFeedback('alerts:settings', 'Save failed.', new RuntimeError(`Access failed at ${path}`)).message, 'Save failed.');
  assert.equal(errorFeedback('accounts', 'Save failed.', new RuntimeError('Use a shorter label.')).message,
    'Save failed. Use a shorter label.');
  assert.equal(errorFeedback('accounts', 'Save failed.', new RuntimeError('Account owner@example.test uses Bearer abc-def-token.')).message,
    'Save failed. Account [email] uses [redacted]');
});
