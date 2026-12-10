const assert = require('node:assert/strict');
const { cp, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');
const { parseWebviewMessage } = require('../dist/shared/rpc');
const { eventually, tempDirectory } = require('./helpers/fixture.cjs');
const { loadExtensionModule, webviewFixture } = require('./helpers/vscode.cjs');

async function sidebar(t, initialState) {
  const { Dashboard } = loadExtensionModule(t, 'dashboard');
  const dashboard = new Dashboard('https://fixture.invalid/extension', () => [], {
    chatTitles: { enabled: true, maskEmails: true },
  });
  const { view } = webviewFixture();
  dashboard.resolveWebviewView(view);
  const { window } = new JSDOM(view.webview.html, { pretendToBeVisual: true });
  const { document } = window;
  const requests = [];
  let state = initialState;
  const globals = { window, document, acquireVsCodeApi: () => ({
    postMessage: message => {
      assert.deepEqual(parseWebviewMessage(message), message);
      requests.push(message);
    },
    getState: () => state,
    setState: next => { state = structuredClone(next); },
  }) };
  for (const name of ['AbortController', 'Element', 'HTMLElement', 'HTMLButtonElement', 'HTMLDetailsElement', 'HTMLFieldSetElement',
    'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTimeElement', 'MessageEvent', 'Option', 'Text']) globals[name] = window[name];
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => {
    window.close();
    dashboard.dispose();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  // Give the emitted browser .js files an ES module package boundary even on Node 20.
  const directory = await tempDirectory(t, 'AgentDeck DOM test ');
  await cp(join(__dirname, '../media/modules'), directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  if (document.readyState === 'loading') {
    await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
  }
  await import(pathToFileURL(join(directory, 'dashboard.js')).href);
  const { patchSelect } = await import(pathToFileURL(join(directory, 'webview/patch.js')).href);
  return {
    document, requests, patchSelect, persisted: () => state,
    send: data => window.dispatchEvent(new window.MessageEvent('message', { data })),
    click: id => document.getElementById(id).click(),
    change: control => control.dispatchEvent(new window.Event('change', { bubbles: true })),
  };
}

const now = new Date();
const observedAt = now.toISOString();
const resetsAt = new Date(now.getTime() + 60 * 60_000).toISOString();
const quotaWindow = { kind: 'primary', usedPercent: 42, durationMinutes: 300, resetsAt };

test('Analytics entry points open the Explorer with the exact quota card account and obey the setting', async t => {
  const { click, document, requests, send } = await sidebar(t);
  const toolbar = document.getElementById('open-analytics');
  assert.equal(toolbar.hidden, true);
  send({ type: 'ui:analyticsEnabled', enabled: true });
  send({ type: 'quotas:update', cards: [{ provider: 'codex', accountId: 'acct_work', accountLabel: 'Work',
    isActive: true, status: 'available', observedAt, windows: [quotaWindow] }] });
  assert.equal(toolbar.hidden, false);
  const deepUsage = document.querySelector('[data-patch-key="codex:acct_work"] .quota-analytics-link');
  assert.ok(deepUsage);
  click('open-analytics');
  deepUsage.click();
  assert.deepEqual(requests.slice(-2), [
    { type: 'ui:openAnalytics' }, { type: 'ui:openAnalytics', provider: 'codex', accountId: 'acct_work' },
  ]);
  send({ type: 'ui:analyticsEnabled', enabled: false });
  assert.equal(toolbar.hidden, true);
  assert.equal(document.querySelector('.quota-analytics-link'), null);
});

test('verified active cards integrate local context while cached/unattributed readings stay in independent QuotaCards', async t => {
  const { document, send } = await sidebar(t);
  const account = { accountId: 'acct_active', accountLabel: 'Work', isActive: true, status: 'available', observedAt };
  const weekly = { ...quotaWindow, kind: 'secondary', durationMinutes: 10_080, usedPercent: 22 };
  const localContext = { sessionId: 'local', observedAt, usedPercent: 38, usedTokens: 38, capacityTokens: 100 };
  send({ type: 'quotas:profile', snapshot: { provider: 'claude', status: 'available', observedAt,
    windows: [quotaWindow, weekly], context: localContext } });
  const claudeCards = document.getElementById('claude-cards');
  const expandedBars = card => [...card.querySelectorAll('.quota-card-expanded progress')].map(bar => bar.getAttribute('aria-label'));
  const saved = { ...account, provider: 'claude', source: 'oauth-api', windows: [quotaWindow] };
  const update = (...cards) => send({ type: 'quotas:update', updatedAt: observedAt, cards });
  update(saved);
  assert.equal(claudeCards.querySelectorAll('.quota-card').length, 1);
  const activeCard = claudeCards.querySelector('[data-patch-key="claude:acct_active"]');
  assert.deepEqual(expandedBars(activeCard), ['Claude Code Work 5-hour usage', 'Claude Code Work Weekly usage', 'Claude Code context usage']);
  assert.equal(activeCard.querySelectorAll('footer.quota-card-footer').length, 1);
  assert.equal(activeCard.querySelector('footer.quota-card-footer time').dateTime, observedAt);

  // Cached-inactive saved account cannot claim live local readings; local profile renders as its own QuotaCard (Option A).
  update({ ...saved, source: 'cached-inactive' });
  assert.equal(claudeCards.querySelectorAll('.quota-card').length, 2);
  const localCard = claudeCards.querySelector('[data-patch-key="claude:local"]');
  assert.deepEqual(expandedBars(localCard), ['Claude Code 5-hour usage', 'Claude Code Weekly usage', 'Claude Code context usage']);
  const cachedCard = claudeCards.querySelector('[data-patch-key="claude:acct_active"]');
  const savedFooter = cachedCard.querySelector('footer.quota-card-footer');
  assert.match(savedFooter.textContent, /^Last received /);
  assert.equal(savedFooter.querySelector('time').dateTime, observedAt);
  const savedToggle = cachedCard.querySelector('.quota-card-toggle');
  assert.match(savedToggle.textContent, /Cached/);
  savedToggle.click();
  assert.equal(savedFooter.parentElement.hidden, true);
  assert.match(savedToggle.textContent, /Cached/);
  update({ ...saved, source: 'cached-inactive', status: 'no-data', observedAt: undefined, windows: [] });
  assert.doesNotMatch(savedToggle.textContent, /Cached/);
  assert.equal(cachedCard.querySelector('.quota-card-collapsed .quota-collapsed-empty').textContent, 'No quota reading.');

  // Expired saved 5-hour window falls back to fresh local 5-hour window inside active card.
  update({ ...saved, windows: [{ ...quotaWindow, resetsAt: observedAt }, weekly] });
  assert.equal(claudeCards.querySelectorAll('.quota-card').length, 1);
  assert.doesNotMatch(savedToggle.textContent, /Cached/);
  assert.deepEqual(expandedBars(claudeCards.querySelector('[data-patch-key="claude:acct_active"]')),
    ['Claude Code Work Weekly usage', 'Claude Code Work 5-hour usage', 'Claude Code context usage']);

  const codexCards = document.getElementById('codex-cards');
  send({ type: 'quotas:profile', snapshot: { provider: 'codex', status: 'available', observedAt, windows: [quotaWindow] } });
  update({ ...saved, provider: 'codex' });
  assert.equal(codexCards.querySelectorAll('.quota-card').length, 1);
  assert.equal(codexCards.querySelector('[data-patch-key="codex:local"]'), null);
  update({ ...saved, provider: 'codex', status: 'unavailable', windows: [] });
  assert.equal(codexCards.querySelectorAll('.quota-card').length, 2);
  assert.ok(codexCards.querySelector('[data-patch-key="codex:local"]'));

  // Option A for Antigravity: cached saved account + live CLI reading produce 2 separate collapsible QuotaCards with zero duplication.
  const gemini = { ...quotaWindow, pool: 'gemini' };
  const claudeGpt = { ...quotaWindow, pool: 'claude-gpt' };
  const agySaved = { ...saved, provider: 'antigravity', source: 'local-hub', windows: [gemini] };
  send({ type: 'quotas:profile', snapshot: { provider: 'antigravity', status: 'available', source: 'cli', observedAt, windows: [gemini, claudeGpt] } });
  update(agySaved);
  const agyCards = document.getElementById('antigravity-cards');
  assert.equal(agyCards.querySelectorAll('.quota-card').length, 1);
  assert.deepEqual(expandedBars(agyCards.querySelector('[data-patch-key="antigravity:acct_active"]')),
    ['Antigravity Work Gemini 5-hour usage', 'Antigravity Work Claude and GPT 5-hour usage']);
  update({ ...agySaved, isActive: false, source: 'cached-inactive', windows: [gemini, claudeGpt] });
  assert.equal(agyCards.querySelectorAll('.quota-card').length, 2);
  const cliCard = agyCards.querySelector('[data-patch-key="antigravity:local"]');
  const cachedAgyCard = agyCards.querySelector('[data-patch-key="antigravity:acct_active"]');
  assert.match(cliCard.querySelector('.quota-card-title').textContent, /Antigravity · CLI/);
  assert.equal(cliCard.querySelector('.quota-card-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(cachedAgyCard.querySelector('.quota-card-toggle').getAttribute('aria-expanded'), 'false');
  assert.deepEqual(expandedBars(cliCard), ['Antigravity Gemini 5-hour usage', 'Antigravity Claude and GPT 5-hour usage']);
});

test('provider and account refresh feedback is independent of Refresh All', async t => {
  const { click, document, requests, send } = await sidebar(t);
  const provider = { provider: 'codex' };
  const account = { ...provider, accountId: 'acct_work' };
  const cards = [{ ...account, accountLabel: 'Work', isActive: true, status: 'available', windows: [quotaWindow] }];
  const update = { type: 'quotas:update', updatedAt: observedAt, cards };
  send({ type: 'quotas:profile', snapshot: { ...provider, status: 'no-data' } });
  const providerButton = document.querySelector('[data-quota-refresh="codex"]');
  providerButton.click();
  send(update);
  const accountButton = document.querySelector('[data-quota-refresh="codex:acct_work"]');
  click('refresh');
  accountButton.focus();
  accountButton.click();
  accountButton.click();
  assert.deepEqual(requests.slice(-3), [
    { type: 'quotas:refresh', ...provider }, { type: 'quotas:refresh' }, { type: 'quotas:refresh', ...account },
  ]);
  send({ type: 'quotas:update', cards: [{ ...cards[0], accountLabel: 'Updated Work' }] });
  assert.match(document.querySelector('[data-focus-id="quota:codex:acct_work"]').textContent, /Updated Work/);
  assert.equal(document.getElementById('quota-updated').dateTime, observedAt);
  assert.equal(document.getElementById('refresh').disabled, true);
  send({ ...update, targeted: true });
  assert.equal(document.activeElement, accountButton);
  assert.equal(document.getElementById('refresh').disabled, true);
  assert.equal(accountButton.getAttribute('aria-busy'), 'true');
  send({ type: 'quotas:refreshResult', target: account });
  assert.equal(accountButton.hasAttribute('aria-busy'), false);
  send({ type: 'quotas:refreshResult', target: provider, error: 'Could not refresh this quota card.', code: 'EACCES' });
  const feedback = document.getElementById('quota-card-refresh-feedback');
  assert.match(feedback.textContent, /Could not refresh this quota card\. \(EACCES\)/);
  feedback.querySelector('button').click();
  assert.deepEqual(requests.at(-1), { type: 'ui:showDiagnostics' });
  send(update);
  assert.equal(document.getElementById('refresh').disabled, false);
});

test('quota opt-ins hide cached grants immediately and unreadable cards offer recovery', async t => {
  const { click, document, requests, send } = await sidebar(t);
  const optIns = (codexResetGrants, claudeUsageLimits) => send({ type: 'quotas:optIns', codexResetGrants, claudeUsageLimits });
  const codex = document.getElementById('codex-cards');
  const claude = document.getElementById('claude-cards');
  const grant = { kind: 'weekly', count: 1, expiresAt: resetsAt };
  const available = { status: 'available', observedAt, windows: [quotaWindow], resetGrants: [grant] };
  const savedAccount = { ...available, provider: 'claude', accountId: 'claude-work', accountLabel: 'Work', isActive: false };
  optIns(true, true);
  send({ type: 'quotas:profile', snapshot: { ...available, provider: 'codex' } });
  send({ type: 'quotas:update', updatedAt: observedAt, cards: [savedAccount] });
  assert.ok(codex.querySelector('details'));
  assert.equal(claude.querySelector('.quota-reset-count').textContent, '1 reset');

  const codexHint = document.getElementById('codex-opt-in');
  const claudeHint = document.getElementById('claude-opt-in');
  optIns(false, true);
  assert.equal(codexHint.hidden, false);
  assert.equal(claudeHint.hidden, true);
  assert.equal(codex.querySelector('details'), null);
  assert.ok(codex.querySelector('progress'));
  assert.ok(claude.querySelector('.quota-reset-count'));
  optIns(false, false);
  assert.equal(claudeHint.hidden, false);
  assert.equal(claude.querySelector('.quota-reset-count'), null);
  click('codex-grant-settings');
  click('claude-usage-settings');
  assert.deepEqual(requests.slice(-2), [
    { type: 'ui:openSettings', query: 'agentDeck.codex.fetchResetGrants' },
    { type: 'ui:openSettings', query: 'agentDeck.claudeCode.fetchUsageLimits' },
  ]);

  // Claude Code no-data renders a full collapsible QuotaCard with CC badge and dedicated action row (not inline button).
  send({ type: 'quotas:update', updatedAt: observedAt, cards: [] });
  send({ type: 'quotas:profile', snapshot: { provider: 'claude', status: 'no-data' } });
  const claudeCard = claude.querySelector('.quota-card');
  assert.equal(claudeCard.querySelector('.provider-badge').textContent, 'CC');
  const setupButton = claudeCard.querySelector('.quota-card-actions button');
  assert.equal(setupButton.textContent, 'Status line setup');
  setupButton.click();
  assert.deepEqual(requests.at(-1), { type: 'ui:openHookSetup' });
  claudeCard.querySelector('.quota-card-toggle').click();
  assert.equal(claudeCard.querySelector('.quota-card-collapsed').textContent, 'Status line setup required');
  claudeCard.querySelector('.quota-card-toggle').click();

  send({ type: 'quotas:profile', snapshot: { provider: 'claude', status: 'unreadable', code: 'EACCES' } });
  assert.match(claude.textContent, /Could not read Claude Code usage data\. \(EACCES\)/);
  claude.querySelector('.quota-card-actions button').click();
  assert.deepEqual(requests.at(-1), { type: 'ui:showDiagnostics' });
  send({ type: 'quotas:profile', snapshot: { provider: 'claude', status: 'unreadable', code: 'PRIVATE_TOKEN' } });
  assert.doesNotMatch(claude.textContent, /PRIVATE_TOKEN/);
  const claudeRefresh = claude.querySelector('[data-quota-refresh="claude"]');
  claudeRefresh.focus();
  const claudeSection = document.getElementById('claude-quota');
  send({ type: 'quotas:profile', snapshot: { provider: 'claude', status: 'unavailable', disabled: true } });
  assert.equal(claudeSection.hidden, true);
  assert.equal(document.getElementById('codex-quota').hidden, false);
  assert.equal(document.activeElement.id, 'open-accounts');
  send({ type: 'quotas:profile', snapshot: { ...available, provider: 'claude' } });
  assert.equal(claudeSection.hidden, false);

  const unreadableAccount = { ...savedAccount, status: 'unreadable', windows: [], code: 'EBUSY' };
  send({ type: 'quotas:update', updatedAt: observedAt, cards: [unreadableAccount] });
  const savedCard = claude.querySelector('[data-patch-key="claude:claude-work"]');
  assert.match(savedCard.querySelector('.quota-card-collapsed').textContent, /Could not read quota data\. \(EBUSY\)/);
  savedCard.querySelector('.quota-card-toggle').click();
  const details = savedCard.querySelector('[data-patch-key="details"]');
  assert.match(details.textContent, /Could not read quota data\. \(EBUSY\)/);
  details.querySelector('.quota-card-actions button').click();
  assert.deepEqual(requests.at(-1), { type: 'ui:showDiagnostics' });
  send({ type: 'quotas:update', updatedAt: observedAt, cards: [{ ...unreadableAccount, code: 'PRIVATE_TOKEN' }] });
  assert.doesNotMatch(savedCard.textContent, /EBUSY|PRIVATE_TOKEN/);
});

test('Quotas moves keyboard focus before hiding a provider or opt-in control', async t => {
  const { document, send } = await sidebar(t);
  const accounts = document.getElementById('open-accounts');
  for (const [provider, buttonId] of [['copilot', 'copilot:sign-in'], ['antigravity', 'ui:showDiagnostics:antigravity']]) {
    send({ type: 'quotas:profile', snapshot: { provider, status: provider === 'copilot' ? 'auth-required' : 'unavailable' } });
    const section = document.getElementById(`${provider}-quota`);
    const control = section.querySelector(`[data-focus-id="${buttonId}"]`);
    control.focus();
    assert.equal(document.activeElement, control);
    send({ type: 'quotas:profile', snapshot: { provider, status: 'unavailable', disabled: true } });
    assert.equal(section.hidden, true);
    assert.equal(document.activeElement, accounts);
  }

  for (const [provider, buttonId] of [['codex', 'codex-grant-settings'], ['claude', 'claude-usage-settings']]) {
    send({ type: 'quotas:optIns', codexResetGrants: false, claudeUsageLimits: false });
    const control = document.getElementById(buttonId);
    control.focus();
    assert.equal(document.activeElement, control);
    send({ type: 'quotas:optIns', codexResetGrants: provider === 'codex', claudeUsageLimits: provider === 'claude' });
    assert.equal(control.closest('.opt-in-notice').hidden, true);
    assert.equal(document.activeElement, accounts);
  }
});

test('hook cards distinguish registration health from observed sessions and open setup', async t => {
  const { click, document, requests, send } = await sidebar(t);
  const cursor = document.getElementById('cursor-activity');
  const kimi = document.getElementById('kimi-activity');
  const setup = document.getElementById('cursor-hook-setup');
  assert.equal(cursor.textContent, 'Checking user hooks…');
  assert.equal(setup.hidden, true);
  const session = { provider: 'cursor', sessionId: 'workspace-session', status: 'waiting',
    last: { provider: 'cursor', kind: 'agent.needsInput', occurredAt: observedAt }, dismissibleAt: Infinity };
  send({ type: 'live:update', rows: [session], tree: [], activeCount: 1 });
  send({ type: 'quotas:hookStatus', providers: { cursor: 'needs-setup', kimi: 'configured' } });
  assert.equal(cursor.textContent, '1 active session · User hooks not configured');
  assert.equal(kimi.textContent, 'Ready · Hooks OK');
  assert.equal(setup.hidden, false);
  click('cursor-hook-setup');
  assert.deepEqual(requests.at(-1), { type: 'ui:openHookSetup' });
  send({ type: 'ui:feedback', scope: 'hookSetup', level: 'error', message: 'Could not open the hook setup guide.' });
  assert.equal(document.getElementById('hook-setup-feedback').textContent, 'Could not open the hook setup guide.');
  send({ type: 'quotas:hookStatus', providers: { cursor: 'configured', kimi: 'unreadable' } });
  assert.equal(cursor.textContent, '1 active session · Hooks OK');
  assert.equal(setup.hidden, true);
  assert.equal(kimi.textContent, 'Could not check user hooks');
  send({ type: 'quotas:hookStatus', providers: { cursor: 'configured', kimi: 'runtime-unavailable' } });
  assert.equal(kimi.textContent, 'Companion runtime unavailable');
});

test('quota cards render text safely and survive refresh and switch-button removal', async t => {
  const { document, requests, send, persisted } = await sidebar(t);
  assert.deepEqual(requests, [{ type: 'ready', tab: 'quotas' }]);
  const percentToggle = document.getElementById('toggle-percent-mode');
  const displayFeedback = document.getElementById('quota-display-feedback');
  assert.equal(percentToggle.disabled, true);
  send({ type: 'quotas:display', percentMode: 'used' });
  assert.equal(percentToggle.disabled, false);
  const expiredGrant = { kind: 'fable', expiresAt: new Date(now.getTime() - 60_000).toISOString(), count: 100 };
  const laterGrant = { kind: 'full', expiresAt: new Date(now.getTime() + 2 * 60 * 60_000).toISOString(), count: 2 };
  const nextGrant = { kind: 'weekly', expiresAt: resetsAt, count: 1 };
  const timelessGrant = { kind: 'five-hour', expiresAt: null, count: 3 };
  const card = { schemaVersion: 1, provider: 'codex', accountId: 'codex-work', accountLabel: '<img src=x onerror=alert(1)>',
    profileHash: 'fixture', isActive: false, status: 'available', source: 'oauth-api',
    observedAt, windows: [quotaWindow], pace: { primary: { elapsedPercent: 20 } },
    resetGrants: [timelessGrant, expiredGrant, laterGrant, nextGrant] };
  const update = fields => send({ type: 'quotas:update', updatedAt: observedAt, cards: [{ ...card, ...fields }] });
  update({});
  const panel = document.querySelector('#codex-cards .quota-card');
  const toggle = panel.querySelector('.quota-card-toggle');
  const switchButton = panel.querySelector('.saved-quota-switch');
  const tick = panel.querySelector('.quota-pace-tick');
  assert.equal(panel.querySelector('img'), null);
  const providerBadge = toggle.querySelector('.provider-badge');
  assert.equal(providerBadge.dataset.provider, 'codex');
  assert.equal(providerBadge.textContent, 'CX');
  assert.equal(providerBadge.getAttribute('aria-label'), 'Codex');
  assert.equal(panel.hasAttribute('data-active'), false);
  assert.ok(switchButton);
  assert.equal(panel.querySelector('progress').getAttribute('aria-label'), `Codex ${card.accountLabel} 5-hour usage`);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(panel.querySelector('footer.quota-card-footer').parentElement.hidden, true);
  const preview = panel.querySelector('.quota-card-collapsed .quota-mini');
  assert.equal(panel.querySelector('.quota-bar').hasAttribute('data-level'), false);
  assert.equal(preview.querySelector('.quota-bar').hasAttribute('data-level'), false);
  assert.match(preview.title, /5-hour: 42% used · Resets in .+ · 20% of the window elapsed/);
  assert.doesNotMatch(preview.title, /%\/hr|At this pace/);
  const count = toggle.querySelector('.quota-reset-count');
  assert.equal(count.textContent, '6 resets');
  assert.equal(count.hidden, false);
  assert.deepEqual(persisted().disclosures, []);
  const { Element: WebviewElement } = document.defaultView;
  const setAttribute = WebviewElement.prototype.setAttribute;
  t.mock.method(WebviewElement.prototype, 'setAttribute', function (name, value) {
    assert.notEqual(name, 'style', 'The webview CSP blocks setting the style attribute.');
    return setAttribute.call(this, name, value);
  });
  update({ isActive: true, pace: { primary: { elapsedPercent: 30 } } });
  assert.equal(panel.hasAttribute('data-active'), true);
  assert.equal(toggle.querySelector('.provider-badge'), providerBadge);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.querySelector('.quota-reset-count').hidden, true);
  assert.equal(panel.querySelector('.quota-pace-tick'), tick);
  assert.equal(tick.style.left, '30%');
  send({ type: 'quotas:display', percentMode: 'left' });
  assert.equal(tick.style.left, '70%');
  send({ type: 'quotas:display', percentMode: 'used' });
  assert.equal(tick.style.left, '30%');
  update({});
  assert.equal(panel.hasAttribute('data-active'), false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  toggle.click();
  assert.equal(toggle.querySelector('.quota-reset-count').hidden, true);
  const grants = panel.querySelector('details');
  const grantSummary = grants.querySelector('summary');
  assert.match(grantSummary.textContent, /Weekly limit reset/);
  assert.equal(grantSummary.querySelector('time').dateTime, resetsAt);
  assert.deepEqual([...grants.querySelectorAll('li')].map(row => row.querySelector('time')?.dateTime),
    [nextGrant.expiresAt, laterGrant.expiresAt, undefined]);
  assert.doesNotMatch(grants.textContent, /Fable/);
  grants.open = true;
  const currentSwitch = panel.querySelector('.saved-quota-switch');
  currentSwitch.focus();
  update({ windows: [{ ...quotaWindow, usedPercent: 65 }] });
  assert.equal(panel.querySelector('.quota-bar').dataset.level, 'warning');
  assert.equal(preview.querySelector('.quota-bar').dataset.level, 'warning');
  update({ planTier: 'Plus', windows: [{ ...quotaWindow, usedPercent: 97 }], pace: undefined });
  const quota = panel.querySelector('.quota-row');
  assert.equal(quota.querySelector('.quota-pct').textContent, '97%');
  assert.match(quota.title, /97% used · Critically low quota/);
  assert.equal(quota.querySelector('time').dateTime, resetsAt);
  assert.match(quota.title, /Resets in .+/);
  assert.doesNotMatch(quota.title, /window elapsed/);
  assert.match(quota.querySelector('progress').getAttribute('aria-description'), /^Resets in /);
  percentToggle.click();
  assert.deepEqual(requests.at(-1), { type: 'ui:togglePercentMode' });
  const attempts = requests.length;
  percentToggle.click();
  assert.equal(requests.length, attempts);
  send({ type: 'ui:feedback', scope: 'quotaDisplay', level: 'error', message: 'Fixture display failure' });
  assert.equal(percentToggle.hasAttribute('aria-busy'), false);
  assert.equal(percentToggle.textContent, 'Show left instead');
  assert.equal(displayFeedback.textContent, 'Fixture display failure');
  percentToggle.click();
  assert.equal(displayFeedback.textContent, '');
  send({ type: 'quotas:display', percentMode: 'left' });
  send({ type: 'ui:percentModeSaved' });
  assert.equal(percentToggle.textContent, 'Show used instead');
  assert.equal(percentToggle.hasAttribute('aria-busy'), false);
  assert.equal(quota.querySelector('.quota-pct').textContent, '3%');
  assert.match(quota.title, /3% left · Critically low quota/);
  assert.equal(quota.querySelector('progress').value, 3);
  assert.equal(quota.querySelector('.quota-bar').dataset.level, 'critical');
  assert.equal(preview.querySelector('.quota-bar').dataset.level, 'critical');
  assert.equal(quota.querySelector('progress').getAttribute('aria-label'), `Codex ${card.accountLabel} 5-hour remaining`);
  assert.equal(preview.querySelector('progress').value, 3);
  assert.equal(document.activeElement, currentSwitch);
  assert.equal(grants.isConnected && grants.open, true);
  assert.equal(new Map(persisted().disclosures).get('quota:codex:codex-work'), true);

  update({ isActive: true });
  assert.equal(document.activeElement, toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  update({ isActive: true, resetGrants: [expiredGrant] });
  assert.equal(toggle.querySelector('.quota-reset-count'), null);
  assert.equal(grants.isConnected, false);
  update({ resetGrants: undefined });
  assert.equal(panel.querySelector('details'), null);
  update({ windows: [{ ...quotaWindow, resetsAt: expiredGrant.expiresAt }] });
  assert.match(quota.title, /Reset due · Scheduled reset was/);
  assert.doesNotMatch(quota.title, /window elapsed|42%/);
  assert.equal(quota.querySelector('progress'), null);
  update({ windows: [{ ...quotaWindow, resetsAt: null }], pace: undefined });
  assert.equal(quota.title, '5-hour: 58% left');
  assert.equal(quota.querySelector('time'), null);
});

test('collapsed cards show tight Context bar and Copilot collapses to an inline summary', async t => {
  const { document, send } = await sidebar(t);
  const first = { sessionId: 's1', observedAt, usedPercent: 22, capacityTokens: 1_000_000, usedTokens: 220_000,
    model: 'gpt-6.2-sol', reasoningEffort: 'medium' };
  send({ type: 'quotas:profile', snapshot: {
    provider: 'codex', status: 'available', observedAt, windows: [quotaWindow],
    context: { active: first, conversations: [first] },
  } });
  send({ type: 'quotas:update', updatedAt: observedAt, cards: [{
    schemaVersion: 1, provider: 'codex', accountId: 'acct-1', accountLabel: 'Codex account 1',
    profileHash: 'f', isActive: true, status: 'available', source: 'oauth-api', observedAt, windows: [quotaWindow],
  }] });
  const codexCard = document.querySelector('#codex-cards .quota-card');
  assert.equal(codexCard.querySelector('.quota-card-expanded').hidden, false);
  assert.match(codexCard.querySelector('.quota-card-subtitle').textContent, /Active.*gpt-6\.2-sol \(Medium\)/);
  assert.match(codexCard.querySelector('.quota-context-expanded').textContent, /22% · 220K \/ 1M/);
  assert.equal(codexCard.querySelector('.quota-context-left').textContent, '780K left');
  codexCard.querySelector('.quota-card-toggle').click();
  assert.equal(codexCard.querySelector('.quota-card-expanded').hidden, true);
  assert.match(codexCard.querySelector('.quota-card-subtitle').textContent, /Active.*gpt-6\.2-sol \(Medium\)/);
  const collapsed = codexCard.querySelector('.quota-card-collapsed');
  assert.equal(collapsed.hidden, false);
  assert.equal(collapsed.querySelector('select'), null);
  assert.equal(collapsed.querySelector('footer'), null);
  const collapsedContext = collapsed.querySelector('.quota-context-collapsed');
  assert.match(collapsedContext.textContent, /Context22% · 220K \/ 1M/);
  assert.equal(collapsedContext.querySelector('.quota-context-bar-text'), null);
  assert.equal(collapsedContext.lastElementChild.className, 'quota-context-metrics');
  assert.equal(collapsedContext.querySelector('progress').value, 22);

  send({ type: 'quotas:profile', snapshot: {
    provider: 'copilot', status: 'available', observedAt,
    windows: [{ kind: 'primary', usedPercent: 88, durationMinutes: null, resetsAt }],
    premium: { used: 1318, limit: 1500, unit: 'credits', resetDate: '2027-01-01' },
  } });
  const copilotCard = document.querySelector('#copilot-cards .quota-card');
  assert.equal(copilotCard.querySelector('.provider-badge').textContent, 'CP');
  const inlineSummary = copilotCard.querySelector('.quota-inline-summary');
  assert.equal(inlineSummary.hidden, true);
  assert.equal(copilotCard.querySelector('.quota-card-expanded').hidden, false);
  copilotCard.querySelector('.quota-card-toggle').click();
  assert.equal(copilotCard.querySelector('.quota-card-expanded').hidden, true);
  assert.equal(inlineSummary.hidden, false);
  assert.match(inlineSummary.textContent, /Credits 88% used/);
});

test('conversation changes that revert to the starting option take precedence over a deferred default', async t => {
  const { document, send, change, persisted } = await sidebar(t);
  const first = { sessionId: 'first', observedAt, usedPercent: 10, capacityTokens: 100, usedTokens: 10 };
  const second = { ...first, sessionId: 'second', usedPercent: 30, usedTokens: 30 };
  const latest = { ...first, sessionId: 'latest', usedPercent: 40, usedTokens: 40 };
  const update = conversations => send({ type: 'quotas:profile', snapshot: {
    provider: 'codex', status: 'available', observedAt, windows: [quotaWindow],
    context: { active: conversations[0], conversations },
  } });
  update([first, second]);
  const select = document.querySelector('#codex-cards select');
  select.focus();
  update([latest, first, second]);
  select.value = 'second';
  change(select);
  select.value = 'first';
  change(select);
  select.blur();
  assert.equal(select.options.length, 3);
  assert.equal(select.value, 'first');
  assert.equal(document.querySelector('#codex-cards [data-patch-key="context-readout"] progress').value, 10);
  assert.equal(persisted().conversations.codex, 'first');
});

test('an unfocused select patch cancels an earlier deferred options update when no blur fired', async t => {
  const { document, patchSelect } = await sidebar(t);
  const selectWith = value => {
    const select = document.createElement('select');
    select.add(new document.defaultView.Option(value, value));
    return select;
  };
  const select = selectWith('initial');
  document.body.append(select);
  select.focus();
  const deferred = t.mock.fn();
  patchSelect(select, selectWith('deferred'), deferred);
  select.remove();
  patchSelect(select, selectWith('current'));
  document.body.append(select);
  select.focus();
  select.blur();
  assert.equal(select.value, 'current');
  assert.equal(deferred.mock.callCount(), 0);
});

test('conversation changes and sidebar filters persist through refresh while focused selects keep their nodes', async t => {
  const { document, requests, send, click, change, persisted } = await sidebar(t, {
    selectedTab: 'tab-alerts', alertFilter: 'relayJob', alertProviderFilter: 'codex',
    liveFilter: 'codex', conversations: { codex: 'selected' },
  });
  assert.deepEqual(requests[0], { type: 'ready', tab: 'alerts' });
  assert.equal(document.getElementById('alert-filter').value, 'relayJob');
  const providerFilter = document.getElementById('alert-provider-filter');
  assert.equal(providerFilter.value, 'codex');
  send({ type: 'alerts:update', snapshot: {
    settings: { relayJob: true, sound: false, minimumDurationSeconds: 0 },
    history: [
      { id: 'relay', category: 'relayJob', delivery: 'sent',
        event: { provider: 'codex', kind: 'relay.job', status: 'completed', occurredAt: observedAt } },
      { id: 'claude-relay', category: 'relayJob', delivery: 'failed',
        event: { provider: 'claude', kind: 'relay.job', status: 'failed', occurredAt: observedAt } },
      { id: 'turn', category: 'completion', delivery: 'sent',
        event: { provider: 'codex', kind: 'agent.finished', occurredAt: observedAt } },
    ],
  } });
  const history = document.getElementById('alert-history');
  assert.match(history.textContent, /Relay job completed/);
  assert.doesNotMatch(history.textContent, /Turn finished|Claude/);
  providerFilter.value = 'claude';
  change(providerFilter);
  assert.match(history.textContent, /Claude Code.*Relay job failed/);
  assert.doesNotMatch(history.textContent, /Codex/);
  assert.equal(persisted().alertProviderFilter, 'claude');
  providerFilter.value = 'cursor';
  change(providerFilter);
  assert.equal(history.textContent, 'No alerts match these filters.');
  const relayToggle = document.querySelector('input[name="relayJob"]');
  const sound = document.querySelector('input[name="sound"]');
  const alertFeedback = document.getElementById('alert-feedback');
  assert.equal(relayToggle.checked, true);
  relayToggle.click();
  const relayRequest = requests.at(-1);
  assert.deepEqual(relayRequest, { type: 'alerts:patchSettings', requestId: relayRequest.requestId, patch: { relayJob: false } });
  assert.equal(relayToggle.getAttribute('aria-busy'), 'true');
  sound.click();
  const soundRequest = requests.at(-1);
  assert.deepEqual(soundRequest.patch, { sound: true });
  send({ type: 'alerts:update', snapshot: { settings: { relayJob: true, sound: false, minimumDurationSeconds: 0 }, history: [] } });
  assert.equal(relayToggle.checked, false);
  assert.equal(sound.checked, true);
  send({ type: 'alerts:settingsResult', requestId: relayRequest.requestId, outcome: 'failed',
    feedback: { type: 'ui:feedback', scope: 'alerts:settings', level: 'error', message: 'Fixture write failure', code: 'EACCES' } });
  assert.equal(relayToggle.checked, true);
  assert.equal(relayToggle.getAttribute('aria-busy'), null);
  send({ type: 'alerts:settingsResult', requestId: soundRequest.requestId, outcome: 'saved' });
  assert.equal(sound.checked, true);
  assert.equal(alertFeedback.textContent, 'Fixture write failure (EACCES)');
  relayToggle.click();
  send({ type: 'alerts:settingsResult', requestId: requests.at(-1).requestId, outcome: 'saved' });
  assert.equal(relayToggle.checked, false);
  assert.equal(alertFeedback.textContent, 'Alert setting saved.');

  const duration = document.querySelector('input[name="minimumDurationSeconds"]');
  const priorRequest = requests.at(-1);
  duration.value = '3601';
  change(duration);
  assert.equal(duration.value, '0');
  assert.equal(requests.at(-1), priorRequest);
  assert.match(alertFeedback.textContent, /Enter a whole number/);
  sound.click();
  send({ type: 'alerts:settingsResult', requestId: requests.at(-1).requestId, outcome: 'saved' });
  assert.equal(alertFeedback.textContent, 'Alert setting saved.');
  duration.focus();
  duration.value = '30';
  send({ type: 'alerts:update', snapshot: { settings: { relayJob: false, sound: false, minimumDurationSeconds: 0 }, history: [] } });
  assert.equal(duration.value, '30');
  change(duration);
  assert.deepEqual(requests.at(-1).patch, { minimumDurationSeconds: 30 });
  send({ type: 'alerts:settingsResult', requestId: requests.at(-1).requestId, outcome: 'saved' });
  assert.equal(duration.value, '30');
  assert.equal(document.querySelector('#live-filter [data-provider="codex"]').getAttribute('aria-pressed'), 'true');
  click('tab-quotas');
  const latest = { sessionId: 'latest', observedAt, usedPercent: 10, capacityTokens: 100, usedTokens: 10 };
  const selected = { ...latest, sessionId: 'selected', usedPercent: 30, usedTokens: 30 };
  const sendContext = conversations => send({ type: 'quotas:profile', snapshot: {
    provider: 'codex', status: 'available', observedAt, windows: [quotaWindow],
    context: { active: conversations[0], conversations },
  } });
  sendContext([latest, selected]);
  const select = document.querySelector('#codex-cards select');
  const originalOption = select.options[1];
  assert.equal(select.value, 'selected');
  assert.match(document.getElementById('codex-cards').textContent, /30% · 30 \/ 100/);
  assert.match(document.getElementById('codex-cards').textContent, /70 left/);
  select.focus();
  sendContext([{ ...latest, sessionId: 'newest' }, latest, selected]);
  assert.equal(document.activeElement, select);
  assert.equal(select.options.length, 2);
  select.value = 'latest';
  change(select);
  select.blur();
  assert.equal(select.options.length, 3);
  assert.equal(select.options[2], originalOption);
  assert.equal(select.value, 'latest');
  assert.equal(persisted().conversations.codex, 'latest');
  assert.match(document.getElementById('codex-cards').textContent, /10% · 10 \/ 100/);
  assert.match(document.getElementById('codex-cards').textContent, /90 left/);

  const claude = document.getElementById('claude-cards');
  const claudeSnapshot = { provider: 'claude', status: 'available', observedAt, windows: [quotaWindow],
    context: { usedPercent: 95, usedTokens: 105, capacityTokens: 100, model: 'Sonnet 4.6', reasoningEffort: 'high' } };
  send({ type: 'quotas:profile', snapshot: claudeSnapshot });
  assert.match(claude.textContent, /Context Sonnet 4\.6 \(High\)95% · 105 \/ 100/);
  assert.match(claude.textContent, /0 left/);
  send({ type: 'quotas:profile', snapshot: { ...claudeSnapshot, context: { usedPercent: 15, capacityTokens: 100 } } });
  assert.match(claude.textContent, /15% · 100 window/);
  assert.doesNotMatch(claude.textContent, /left/);
});

test('RPC error replies unblock refresh, alert and account actions without losing the account request identity', async t => {
  const { document, requests, send, click, change } = await sidebar(t);
  const refresh = document.getElementById('refresh');
  const feedback = document.getElementById('refresh-feedback');
  const timestamp = document.getElementById('quota-updated');
  assert.equal(timestamp.hidden, true);
  send({ type: 'quotas:update', updatedAt: observedAt, cards: [] });
  assert.equal(timestamp.hidden, false);
  assert.equal(timestamp.dateTime, observedAt);
  const copySummary = document.getElementById('copy-summary');
  const summaryFeedback = document.getElementById('summary-feedback');
  click('copy-summary');
  assert.deepEqual(requests.at(-1), { type: 'ui:copySummary' });
  assert.equal(copySummary.getAttribute('aria-busy'), 'true');
  send({ type: 'ui:feedback', scope: 'summary', level: 'error', message: 'Fixture clipboard failure' });
  assert.equal(copySummary.hasAttribute('aria-busy'), false);
  assert.equal(summaryFeedback.textContent, 'Fixture clipboard failure');
  click('copy-summary');
  send({ type: 'ui:feedback', scope: 'summary', level: 'info', message: 'Quota summary copied.' });
  assert.equal(summaryFeedback.textContent, 'Quota summary copied.');
  assert.equal(copySummary.hasAttribute('aria-busy'), false);
  click('tab-live');
  const maskEmails = document.getElementById('mask-emails');
  assert.equal(maskEmails.disabled, true);
  send({ type: 'ui:maskEmails', enabled: true });
  assert.equal(maskEmails.getAttribute('aria-pressed'), 'true');
  click('mask-emails');
  assert.deepEqual(requests.at(-1), { type: 'ui:toggleMaskEmails' });
  const requestCount = requests.length;
  click('mask-emails');
  assert.equal(requests.length, requestCount);
  send({ type: 'ui:feedback', scope: 'privacy', level: 'error', message: 'Fixture privacy failure' });
  assert.equal(maskEmails.getAttribute('aria-pressed'), 'true');
  assert.equal(document.getElementById('privacy-feedback').textContent, 'Fixture privacy failure');
  click('mask-emails');
  send({ type: 'ui:maskEmails', enabled: false });
  send({ type: 'ui:maskEmailsSaved' });
  assert.equal(maskEmails.getAttribute('aria-pressed'), 'false');
  assert.equal(maskEmails.hasAttribute('aria-busy'), false);
  assert.equal(refresh.closest('#dashboard-toolbar'), document.querySelector('header.dashboard-toolbar'));
  assert.equal(refresh.closest('[hidden]'), null);
  click('open-settings');
  assert.deepEqual(requests.at(-1), { type: 'ui:openSettings' });
  send({ type: 'ui:feedback', scope: 'settings', level: 'error', message: 'Fixture settings failure' });
  const settingsFeedback = document.getElementById('settings-feedback');
  assert.equal(settingsFeedback.textContent, 'Fixture settings failure');
  click('open-settings');
  assert.equal(settingsFeedback.textContent, '');
  click('refresh');
  assert.equal(refresh.disabled, true);
  assert.deepEqual(requests.at(-1), { type: 'quotas:refresh' });
  send({ type: 'ui:feedback', scope: 'quotas', level: 'error', message: 'Fixture failure', code: 'EACCES' });
  assert.equal(refresh.disabled, false);
  assert.equal(feedback.hidden, false);
  assert.equal(feedback.textContent, 'Fixture failure (EACCES)');
  click('open-diagnostics');
  assert.deepEqual(requests.at(-1), { type: 'ui:showDiagnostics' });
  send({ type: 'ui:feedback', scope: 'diagnostics', level: 'error', message: 'Fixture diagnostics failure' });
  assert.equal(document.getElementById('diagnostics-feedback').textContent, 'Fixture diagnostics failure');

  const alertControl = document.getElementById('alert-quick-control');
  const strip = document.getElementById('alert-strip-summary');
  const quickMute = document.getElementById('alert-strip-toggle');
  send({ type: 'alerts:quiet', settings: { muted: false } });
  send({ type: 'alerts:strip', desktopEnabled: true, sound: true,
    latest: { provider: 'codex', kind: 'agent.finished', occurredAt: observedAt } });
  assert.match(strip.textContent, /Sound on.*Last: Codex.*Turn finished/);
  alertControl.value = '15';
  change(alertControl);
  assert.deepEqual(requests.at(-1), { type: 'alerts:toggleSnooze', minutes: 15 });
  assert.equal(alertControl.disabled, true);
  assert.equal(quickMute.getAttribute('aria-disabled'), 'true');
  assert.equal(quickMute.getAttribute('aria-busy'), 'true');
  send({ type: 'ui:feedback', scope: 'alerts:snooze', level: 'error', message: 'Fixture snooze failure' });
  assert.equal(alertControl.disabled, false);
  assert.equal(quickMute.getAttribute('aria-disabled'), 'false');
  assert.equal(quickMute.hasAttribute('aria-busy'), false);
  assert.equal(document.getElementById('alert-quick-feedback').textContent, 'Fixture snooze failure');
  alertControl.value = 'indefinite';
  change(alertControl);
  assert.deepEqual(requests.at(-1), { type: 'alerts:toggleSnooze', indefinite: true });
  send({ type: 'alerts:quiet', settings: { muted: false, snoozedUntil: 'indefinite' } });
  send({ type: 'alerts:snoozeSaved' });
  assert.equal(alertControl.options[0].textContent, 'Snoozed until resumed');
  assert.equal(alertControl.options[1].textContent, 'End snooze');
  assert.match(strip.textContent, /Snoozed until resumed/);
  assert.equal(quickMute.textContent, 'End snooze');
  quickMute.focus();
  click('alert-strip-toggle');
  assert.deepEqual(requests.at(-1), { type: 'alerts:toggleSnooze' });
  assert.equal(quickMute.disabled, false);
  assert.equal(document.activeElement, quickMute);
  const pendingRequestCount = requests.length;
  click('alert-strip-toggle');
  assert.equal(requests.length, pendingRequestCount);
  send({ type: 'ui:feedback', scope: 'alerts:snooze', level: 'error', message: 'Fixture resume failure' });
  assert.equal(document.activeElement, quickMute);
  assert.equal(quickMute.textContent, 'End snooze');
  assert.equal(quickMute.getAttribute('aria-disabled'), 'false');
  click('alert-strip-toggle');
  assert.equal(requests.length, pendingRequestCount + 1);
  send({ type: 'alerts:quiet', settings: { muted: false } });
  assert.equal(quickMute.getAttribute('aria-busy'), 'true');
  send({ type: 'alerts:snoozeSaved' });
  assert.equal(document.activeElement, quickMute);
  assert.equal(alertControl.disabled, false);
  assert.equal(alertControl.options[1].textContent, 'Mute alerts');
  click('alert-strip-toggle');
  assert.deepEqual(requests.at(-1), { type: 'alerts:toggleSnooze' });
  send({ type: 'alerts:quiet', settings: { muted: true } });
  send({ type: 'alerts:snoozeSaved' });
  assert.equal(quickMute.textContent, 'Unmute alerts');
  assert.match(strip.textContent, /Alerts muted/);
  click('alert-strip-summary');
  assert.deepEqual(requests.at(-1), { type: 'tab:select', tab: 'alerts' });
  assert.equal(document.activeElement.id, 'tab-alerts');
  click('tab-quotas');

  click('open-accounts');
  const details = document.getElementById('account-details-feedback');
  const read = requests.at(-1);
  assert.equal(read.type, 'accounts:read');
  assert.equal(read.provider, 'codex');
  send({ type: 'accounts:details', provider: read.provider, requestId: 'different', status: 'unavailable', message: 'Stale' });
  assert.match(details.textContent, /Reading saved accounts/);
  send({ type: 'accounts:details', provider: read.provider, requestId: read.requestId, status: 'unavailable', message: 'Unavailable' });
  assert.equal(details.textContent, 'Unavailable');

  const action = document.getElementById('import-current');
  action.click();
  assert.equal(action.getAttribute('aria-disabled'), 'true');
  assert.deepEqual(requests.at(-1), { type: 'accounts:action', action: 'importCurrent', provider: 'codex' });
  send({ type: 'ui:feedback', scope: 'accounts', level: 'error', message: 'Import failed' });
  send({ type: 'accounts:busy', busy: false });
  assert.equal(action.getAttribute('aria-disabled'), 'false');
  assert.equal(document.getElementById('account-action-feedback').textContent, 'Import failed');
  send({ type: 'accounts:readRejected' });
  assert.match(details.textContent, /Could not read saved accounts/);
});

test('Accounts drawer follows saved quota readings without moving focus or fetching them again', async t => {
  const { click, document, requests, send } = await sidebar(t);
  const work = { provider: 'codex', accountId: 'acct_work', label: 'Work account', isActive: false,
    storageMode: 'vault-file', authState: 'ok', resetGrantCount: 0 };
  const personal = { ...work, accountId: 'acct_personal', label: 'Personal account', isActive: true };
  const card = { schemaVersion: 1, provider: work.provider, accountId: work.accountId, accountLabel: work.label,
    profileHash: 'fixture', isActive: false, status: 'available', source: 'cached-inactive', observedAt,
    windows: [quotaWindow, { ...quotaWindow, kind: 'secondary', durationMinutes: 10_080, usedPercent: 70 }],
    resetGrants: [{ kind: 'weekly', expiresAt: resetsAt, count: 2 }] };
  const publish = (...cards) => send({ type: 'quotas:update', cards });
  const otherProvider = { ...card, provider: 'claude', windows: [{ ...quotaWindow, usedPercent: 99 }] };
  send({ type: 'quotas:optIns', codexResetGrants: true, claudeUsageLimits: true });
  publish(card, otherProvider);
  click('open-accounts');
  const { requestId } = requests.at(-1);
  send({ type: 'accounts:details', provider: 'codex', requestId, status: 'available', accounts: [work, personal], backups: [] });
  const [workRow, personalRow] = document.querySelectorAll('#managed-accounts > li');
  const preview = workRow.querySelector('.account-quota-preview');
  const bars = () => [...preview.querySelectorAll('progress')];
  assert.deepEqual(bars().map(bar => bar.value), [42, 70]);
  assert.equal(bars()[0].getAttribute('aria-label'), 'Codex Work account 5-hour usage');
  assert.match(preview.textContent, /Cached reading · 2 resets/);
  assert.equal(personalRow.querySelector('.account-quota-preview'), null);

  const switchButton = workRow.querySelector('button');
  switchButton.focus();
  const requestCount = requests.length;
  publish({ ...card, source: 'oauth-api', windows: [{ ...quotaWindow, usedPercent: 25 }] }, otherProvider);
  assert.equal(workRow.querySelector('.account-quota-preview'), preview);
  assert.deepEqual(bars().map(bar => bar.value), [25]);
  assert.doesNotMatch(preview.textContent, /Cached/);
  send({ type: 'quotas:display', percentMode: 'left' });
  assert.deepEqual(bars().map(bar => bar.value), [75]);
  send({ type: 'quotas:optIns', codexResetGrants: false, claudeUsageLimits: true });
  assert.doesNotMatch(preview.textContent, /2 resets/);
  publish(otherProvider);
  assert.equal(workRow.querySelector('.account-quota-preview'), null);
  assert.equal(document.activeElement, switchButton);
  assert.equal(requests.length, requestCount);
});

test('Accounts drawer shows saved sign-in state and controls the active account lock', async t => {
  const { click, document, requests, send } = await sidebar(t);
  const active = { provider: 'codex', accountId: 'acct_active', label: 'Active account', planTier: 'Plus',
    isActive: true, storageMode: 'vault-file', authState: 'ok', resetGrantCount: 0 };
  const expired = { ...active, accountId: 'acct_expired', label: 'Work account', isActive: false, authState: 'expired' };
  const policy = { enabled: true, weeklyRemainingThreshold: 10, lockDurationMinutes: 45 };
  const publishDetails = (accounts, lockUntil) => send({
    type: 'accounts:details', provider: 'codex', status: 'available', requestId: requests.at(-1).requestId,
    accounts, backups: [], policy, lockUntil,
  });

  click('open-accounts');
  publishDetails([active, expired]);
  const [activeRow, expiredRow] = document.querySelectorAll('#managed-accounts > li');
  const lock = activeRow.querySelector('button');
  assert.equal(lock.textContent, 'Lock 45m');
  assert.equal(lock.getAttribute('aria-describedby'), 'account-lock-status');
  assert.equal(document.getElementById('account-lock').hidden, true);
  assert.deepEqual([...activeRow.querySelectorAll('.badge')].map(badge => badge.textContent), ['Plus', 'Active']);
  assert.equal(activeRow.querySelector('.account-sign-in-status').textContent, 'Sign-in saved');
  assert.equal(expiredRow.querySelector('.account-sign-in-status').textContent, 'Sign-in expired');
  assert.equal(expiredRow.querySelector('button').textContent, 'Switch');

  lock.focus();
  lock.click();
  assert.deepEqual(requests.at(-1), { type: 'accounts:action', action: 'lock', provider: 'codex' });
  send({ type: 'accounts:busy', busy: false });
  publishDetails([active, expired], resetsAt);
  assert.equal(document.activeElement, lock);
  assert.equal(lock.textContent, 'Unlock Auto-Switch');
  assert.match(document.getElementById('account-lock-status').textContent, /Locked until/);
  lock.click();
  assert.deepEqual(requests.at(-1), { type: 'accounts:action', action: 'unlock', provider: 'codex' });
  send({ type: 'accounts:busy', busy: false });
  publishDetails([expired]);
  assert.equal(document.getElementById('account-lock').hidden, false);
  assert.equal(document.activeElement, document.querySelector('#account-providers [data-provider="codex"]'));
});

test('Live session headings update age without replacing keyboard focus', async t => {
  const { click, document, send } = await sidebar(t);
  const started = Date.parse(observedAt);
  let time = started + 4000;
  t.mock.method(Date, 'now', () => time);
  click('tab-live');
  const sessionId = 'claude-live-session';
  const key = `claude:${sessionId}`;
  const session = { provider: 'claude', sessionId, status: 'active', startedAt: observedAt, dismissibleAt: Infinity,
    displayTitle: '<b>Build dashboard</b>', projectLabel: 'AgentDeck', contextPercent: 14.2, accountLabel: 'Work',
    last: { provider: 'claude', kind: 'agent.active', occurredAt: observedAt } };
  const publish = row => send({ type: 'live:update', rows: [row], tree: [{ key, children: [] }], activeCount: 1 });
  publish(session);
  const card = document.querySelector(`[data-session="${key}"]`);
  const summary = card.querySelector('summary');
  const badge = summary.querySelector('.provider-badge');
  assert.equal(badge.dataset.provider, 'claude');
  assert.equal(badge.textContent, 'CC');
  assert.equal(badge.getAttribute('aria-label'), 'Claude Code');
  const title = summary.querySelector('strong.session-title');
  assert.equal(title.textContent, session.displayTitle);
  assert.equal(title.querySelector('b'), null);
  assert.deepEqual([...summary.querySelectorAll('.session-badge')].map(badge => badge.textContent), ['Ctx 14%', 'Work']);
  const age = summary.querySelector('time');
  assert.equal(age.dateTime, observedAt);
  assert.equal(age.textContent, '4s ago');
  assert.equal(card.querySelector('dl code').textContent, sessionId.slice(0, 12));
  summary.focus();
  time += 2000;
  await eventually(() => age.textContent === '6s ago');
  assert.equal(document.activeElement, summary);

  send({ type: 'live:clearTitles' });
  assert.equal(title.textContent, 'AgentDeck');
  publish({ ...session, status: 'waiting', displayTitle: undefined, projectLabel: undefined });
  assert.equal(card.dataset.status, 'waiting');
  assert.equal(title.textContent, sessionId.slice(0, 12));
  assert.equal(summary.querySelector('.session-status').textContent, 'Needs input');
  assert.equal(summary.querySelector('time'), null);
  assert.equal(document.activeElement, summary);

  const filter = document.querySelector('#live-filter [data-provider="antigravity"]');
  assert.equal(filter.textContent, 'AG');
  filter.click();
  assert.equal(filter.getAttribute('aria-pressed'), 'true');
  assert.equal(document.activeElement, filter);
});

test('Live keeps focus visible when an older worker moves into completed rows', async t => {
  const { click, document, send } = await sidebar(t);
  click('tab-live');
  const parent = { provider: 'codex', sessionId: 'parent', status: 'active', startedAt: observedAt, dismissibleAt: Infinity,
    last: { provider: 'codex', kind: 'agent.active', occurredAt: observedAt } };
  const worker = { ...parent, provider: 'claude', sessionId: 'worker', parentSessionId: 'parent', parentProvider: 'codex',
    last: { provider: 'claude', kind: 'agent.active', occurredAt: observedAt } };
  const completed = Array.from({ length: 4 }, (_, index) => ({
    ...worker, sessionId: `done-${index}`, status: 'finished',
    last: { ...worker.last, kind: 'agent.finished', occurredAt: new Date(now.getTime() + (index + 1) * 1000).toISOString() },
  }));
  const publish = (...children) => send({ type: 'live:update', rows: [parent, ...children],
    activeCount: 1 + children.filter(child => child.status === 'active').length,
    tree: [{ key: 'codex:parent', children: children.map(child => ({ key: `claude:${child.sessionId}`, children: [] })) }],
  });
  publish(...completed, worker);
  const parentCard = document.querySelector('[data-session="codex:parent"]');
  const toggle = card => {
    card.open = !card.open;
    card.dispatchEvent(new document.defaultView.Event('toggle'));
  };
  toggle(parentCard);

  const workerGroup = parentCard.querySelector('.worker-group');
  const directWorkers = () => [...workerGroup.querySelectorAll('.worker-rail > .session-list > li > .worker-card')]
    .map(card => card.dataset.session);
  assert.deepEqual(directWorkers(), ['claude:worker', 'claude:done-3', 'claude:done-2', 'claude:done-1']);
  const completedGroup = workerGroup.querySelector('.completed-workers');
  const completedSummary = completedGroup.querySelector('summary');
  assert.equal(completedGroup.open, false);
  assert.equal(completedSummary.textContent, 'Show 1 more completed');
  const workerSummary = () => workerGroup.querySelector('[data-session="claude:worker"] > summary');
  workerSummary().focus();
  assert.equal(document.activeElement, workerSummary());

  const finishedWorker = { ...worker, status: 'finished', last: { ...worker.last, kind: 'agent.finished' } };
  publish(...completed, finishedWorker);
  assert.equal(completedSummary.textContent, 'Show 2 more completed');
  assert.ok(completedGroup.contains(workerSummary()));
  assert.equal(document.activeElement, completedSummary);
  toggle(completedGroup);
  workerSummary().focus();
  publish(...completed, finishedWorker);
  assert.equal(completedGroup.open, true);
  assert.equal(document.activeElement, workerSummary());
  completedSummary.focus();
  publish(...completed.slice(0, 2), finishedWorker);
  assert.equal(workerGroup.querySelector('.completed-workers'), null);
  assert.equal(document.activeElement, workerGroup.querySelector('summary'));
});

test('Live offers verified Relay worker actions and keeps feedback on the originating tab', async t => {
  const { click, document, requests, send } = await sidebar(t);
  click('tab-live');
  const list = document.getElementById('live-sessions');
  assert.match(list.textContent, /Reading local events/);
  send({ type: 'live:update', rows: [], tree: [], activeCount: 0 });
  assert.match(list.textContent, /No recent agent or job activity/);
  const jobId = 'c'.repeat(16);
  const parent = { provider: 'codex', sessionId: 'parent', status: 'active', startedAt: observedAt, dismissibleAt: Infinity,
    last: { provider: 'codex', kind: 'agent.active', occurredAt: observedAt } };
  const worker = { ...parent, provider: 'claude', sessionId: 'child', relayJobId: jobId, origin: 'relay',
    last: { ...parent.last, provider: 'claude' } };
  send({ type: 'live:update', rows: [parent, worker], activeCount: 2,
    tree: [{ key: 'codex:parent', children: [{ key: 'claude:child', children: [] }] }] });
  const parentCard = list.querySelector('[data-session="codex:parent"]');
  assert.match(parentCard.querySelector('.worker-preview').textContent, /1 running/);
  assert.equal(parentCard.open, false);
  parentCard.open = true;
  parentCard.dispatchEvent(new document.defaultView.Event('toggle'));
  assert.match(parentCard.querySelector('.worker-group summary').textContent, /Workers · 1 running/);
  assert.equal(list.querySelector('.relay-actions'), null);
  const job = { jobId, provider: 'claude', status: 'running', startedAt: observedAt, logsId: 'a'.repeat(16), cancelId: 'b'.repeat(16) };
  const publishJobs = (...jobs) => send({ type: 'relay:update', status: 'available', jobs });
  publishJobs({ ...job, provider: 'codex' });
  assert.equal(list.querySelector('.relay-actions'), null);
  publishJobs(job);
  const logs = list.querySelector('.relay-logs');
  logs.click();
  assert.deepEqual(requests.at(-1), { type: 'relay:logs', jobId, logsId: job.logsId });
  send({ type: 'relay:logsResult', jobId, outcome: 'empty' });
  assert.match(document.getElementById('live-relay-feedback').textContent, /no log output/);
  const cancel = list.querySelector('.relay-cancel');
  cancel.focus();
  cancel.click();
  assert.equal(cancel.getAttribute('aria-disabled'), 'true');
  assert.deepEqual(requests.at(-1), { type: 'relay:cancel', jobId, cancelId: job.cancelId });
  click('tab-relay');
  assert.equal(document.querySelector('#relay-jobs .relay-cancel').getAttribute('aria-disabled'), 'true');
  send({ type: 'relay:cancelResult', jobId, outcome: 'requested' });
  assert.equal(document.getElementById('relay-feedback').textContent, '');
  assert.equal(document.getElementById('live-relay-feedback').textContent, 'Cancellation requested.');
  click('tab-live');
  cancel.focus();
  assert.equal(document.activeElement, cancel);
  publishJobs({ ...job, cancelId: undefined, status: 'cancelling' });
  assert.equal(list.querySelector('.relay-cancel'), null);
  assert.equal(document.activeElement.dataset.focusId, 'summary:claude:child');
  assert.equal(list.querySelector('.relay-logs').getAttribute('aria-disabled'), 'false');
});

test('Relay renders empty and unavailable states and updates a job card in place', async t => {
  const { document, requests, send, click } = await sidebar(t);
  const runningBadge = document.getElementById('relay-count');
  const tab = document.getElementById('tab-relay');
  assert.equal(runningBadge.hidden, true);
  send({ type: 'relay:runningCount', count: 2 });
  assert.equal(document.getElementById('relay').hidden, true);
  assert.equal(runningBadge.hidden, false);
  assert.equal(runningBadge.textContent, '2');
  assert.equal(tab.getAttribute('aria-label'), 'Relay, 2 running jobs');
  send({ type: 'relay:runningCount', count: 0 });
  assert.equal(runningBadge.hidden, true);
  assert.equal(tab.hasAttribute('aria-label'), false);
  const setInterval = t.mock.method(document.defaultView, 'setInterval');
  const clearInterval = t.mock.method(document.defaultView, 'clearInterval');
  const start = Date.parse(observedAt);
  let clock = start + 5000;
  t.mock.method(Date, 'now', () => clock);
  const quotasTab = document.getElementById('tab-quotas');
  const key = value => new document.defaultView.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true });
  quotasTab.focus();
  quotasTab.dispatchEvent(key('End'));
  assert.equal(document.activeElement, tab);
  assert.equal(tab.getAttribute('aria-selected'), 'true');
  assert.equal(quotasTab.tabIndex, -1);
  assert.deepEqual(requests.at(-1), { type: 'tab:select', tab: 'relay' });
  assert.equal(document.getElementById('relay').hidden, false);
  tab.dispatchEvent(key('ArrowRight'));
  assert.equal(document.activeElement, quotasTab);
  assert.equal(tab.getAttribute('aria-selected'), 'false');
  assert.equal(document.getElementById('relay').hidden, true);
  click('tab-relay');
  const status = document.getElementById('relay-status');
  const list = document.getElementById('relay-jobs');
  const health = document.getElementById('relay-health');
  const advisory = document.getElementById('relay-quota-advisory');
  send({ type: 'relay:healthUpdate',
    adapters: [{ route: 'codex', provider: 'codex', state: 'degraded', supportsWrite: true, remainingPercent: 10 }],
    advisories: [{ provider: 'codex', accountLabel: '<i>Text only</i>', windowLabel: 'Weekly', usedPercent: 90, level: 'critical' }] });
  assert.match(health.textContent, /Codex.*Limited.*10% left/);
  assert.equal(advisory.hidden, false);
  assert.equal(advisory.querySelector('i'), null);
  assert.match(advisory.textContent, /Critical.*90% used/);
  click('relay-quota-accounts');
  assert.equal(document.getElementById('accounts-panel').hidden, false);
  assert.equal(requests.at(-1).type, 'accounts:read');
  click('tab-relay');
  send({ type: 'relay:healthUpdate', adapters: [], advisories: [] });
  assert.equal(advisory.hidden, true);
  send({ type: 'relay:update', status: 'available', jobs: [] });
  assert.equal(status.textContent, 'No recent Relay jobs.');
  assert.equal(setInterval.mock.callCount(), 0);
  const job = { jobId: 'a'.repeat(16), provider: 'kimi', parentProvider: 'codex', workdirLabel: '<i>Text only</i>',
    status: 'running', startedAt: observedAt, lastHeartbeatAt: new Date(start + 3000).toISOString(),
    requestedOverrides: { model: 'provider/model', reasoningEffort: 'high' },
    timeoutSeconds: 0, quiescence: { state: 'active' } };
  send({ type: 'relay:update', status: 'available', jobs: [job] });
  assert.equal(setInterval.mock.callCount(), 1);
  const card = list.firstElementChild;
  assert.equal(status.hidden, true);
  assert.equal(card.querySelector('i'), null);
  assert.equal(card.querySelector('.relay-cancel'), null);
  assert.equal(card.querySelector('.relay-logs'), null);
  assert.equal(card.querySelector('strong').textContent, 'Codex → Kimi Code');
  assert.match(card.textContent, /Running.*No timeout/);
  assert.match(card.textContent, /Recorded worker stateWorker active/);
  assert.equal(card.querySelector('time').dateTime, observedAt);
  const badge = card.querySelector('.relay-overrides');
  assert.equal(badge.textContent, 'provider/model · high');
  assert.match(badge.title, /Requested/);
  const detail = label => [...card.querySelectorAll('dt')].find(term => term.textContent === label)?.nextElementSibling;
  assert.equal(detail('Elapsed').textContent, '5s');
  assert.equal(detail('Heartbeat age').textContent, '2s');
  const cancelId = 'c'.repeat(16);
  const logsId = 'f'.repeat(16);
  send({ type: 'relay:update', status: 'available', jobs: [{ ...job, canCancel: true, cancelId, logsId,
    logSizes: [{ stream: 'stdout', bytes: 42 }] }] });
  assert.equal(card.querySelector('.relay-log-activity').textContent, 'stdout 42 B');
  assert.equal(card.querySelectorAll('.relay-actions .dashboard-button').length, 2);
  card.querySelector('.relay-logs').click();
  assert.deepEqual(requests.at(-1), { type: 'relay:logs', jobId: job.jobId, logsId });
  send({ type: 'relay:logsResult', jobId: job.jobId, outcome: 'empty' });
  assert.match(document.getElementById('relay-feedback').textContent, /no log output/);
  const cancel = card.querySelector('.relay-cancel');
  cancel.focus();
  clock = start + 65_000;
  const requestCount = requests.length;
  await eventually(() => detail('Elapsed').textContent === '1m 5s' && detail('Heartbeat age').textContent === '1m 2s');
  assert.equal(detail('Elapsed').querySelector('time').dateTime, 'PT65S');
  assert.equal(document.activeElement, cancel);
  assert.equal(requests.length, requestCount);
  cancel.click();
  cancel.click();
  assert.equal(cancel.getAttribute('aria-disabled'), 'true');
  assert.deepEqual(requests.filter(request => request.type === 'relay:cancel'),
    [{ type: 'relay:cancel', jobId: job.jobId, cancelId }]);
  send({ type: 'relay:cancelResult', jobId: job.jobId, outcome: 'failed' });
  assert.equal(cancel.getAttribute('aria-disabled'), 'false');
  assert.equal(document.getElementById('relay-feedback').textContent, 'Could not request cancellation.');
  cancel.click();
  send({ type: 'relay:cancelResult', jobId: job.jobId, outcome: 'requested' });
  send({ type: 'relay:update', status: 'available', jobs: [{ ...job, status: 'cancelling', logsId }] });
  assert.equal(card.querySelector('.badge').textContent, 'Cancelling');
  assert.equal(card.querySelector('.relay-cancel'), null);
  assert.equal(document.activeElement, card.querySelector('.relay-logs'));
  assert.equal(setInterval.mock.callCount(), 1);
  const reviewId = 'd'.repeat(16);
  send({ type: 'relay:update', status: 'available', jobs: [{ ...job, status: 'completed', finishedAt: new Date(start + 20_000).toISOString(),
    reviewId, quiescence: { state: 'verified_stopped', scope: 'job_object' } }] });
  assert.equal(list.firstElementChild, card);
  assert.equal(card.querySelector('.badge').textContent, 'Completed');
  assert.match(card.textContent, /Recorded worker stateJob Object empty/);
  assert.equal(detail('Elapsed').textContent, '20s');
  assert.equal(detail('Heartbeat age'), undefined);
  assert.equal(detail('Last heartbeat').querySelector('time').dateTime, job.lastHeartbeatAt);
  assert.equal(card.querySelector('time[data-relay-since]'), null);
  assert.equal(clearInterval.mock.callCount(), 1);
  card.querySelector('.relay-review').click();
  assert.deepEqual(requests.at(-1), { type: 'relay:review', jobId: job.jobId, reviewId });
  send({ type: 'relay:reviewResult', jobId: job.jobId, outcome: 'unsupported_content' });
  assert.match(document.getElementById('relay-feedback').textContent, /unsupported encoding/);
  card.querySelector('.relay-apply').click();
  assert.deepEqual(requests.at(-1), { type: 'relay:apply', jobId: job.jobId, reviewId });
  send({ type: 'relay:applyResult', jobId: job.jobId, outcome: 'review_changed' });
  assert.match(document.getElementById('relay-feedback').textContent, /changed during confirmation/);
  const recoverId = 'a'.repeat(16);
  send({ type: 'relay:update', status: 'available', jobs: [{ ...job, status: 'failed', recoverId,
    quiescence: { state: 'unverified' } }] });
  const recover = card.querySelector('.relay-recover');
  recover.click();
  assert.deepEqual(requests.at(-1), { type: 'relay:recover', jobId: job.jobId, recoverId });
  assert.equal(recover.getAttribute('aria-disabled'), 'true');
  send({ type: 'relay:recoverResult', jobId: job.jobId, outcome: 'blocked' });
  assert.equal(recover.getAttribute('aria-disabled'), 'false');
  assert.match(document.getElementById('relay-feedback').textContent, /could not verify/);
  send({ type: 'relay:update', status: 'available', jobs: [{ ...job, status: 'runner_lost', reviewId,
    quiescence: { state: 'verified_stopped', scope: 'job_object' } }] });
  assert.equal(card.querySelector('.relay-recover'), null);
  assert.ok(card.querySelector('.relay-review'));
  assert.equal(card.querySelector('.relay-apply'), null);
  card.querySelector('.relay-abandon').focus();
  card.querySelector('.relay-abandon').click();
  assert.deepEqual(requests.at(-1), { type: 'relay:abandon', jobId: job.jobId, reviewId });
  send({ type: 'relay:abandonResult', jobId: job.jobId, outcome: 'abandoned' });
  assert.match(document.getElementById('relay-feedback').textContent, /file claims released/);
  send({ type: 'relay:update', status: 'available', jobs: [{ ...job, status: 'cancelled', reviewId,
    quiescence: { state: 'verified_stopped', scope: 'not_launched' } }] });
  assert.equal(card.querySelector('.relay-review'), null);
  assert.equal(card.querySelector('.relay-apply'), null);
  card.querySelector('.relay-abandon').click();
  assert.deepEqual(requests.at(-1), { type: 'relay:abandon', jobId: job.jobId, reviewId });
  send({ type: 'relay:abandonResult', jobId: job.jobId, outcome: 'abandoned' });
  send({ type: 'relay:update', status: 'available', jobs: [{ ...job, status: 'completed' }] });
  assert.equal(card.querySelector('.relay-abandon'), null);
  assert.equal(document.activeElement, document.getElementById('tab-relay'));
  send({ type: 'relay:update', status: 'unavailable' });
  assert.equal(list.children.length, 0);
  assert.equal(status.hidden, false);
  assert.equal(status.textContent, 'Could not read local Relay jobs.');
});

test('Quotas provider reorder applies CSS order and persists moves across visible providers', async t => {
  const { document, requests, send } = await sidebar(t);
  send({ type: 'ui:providerOrder', order: ['antigravity', 'codex', 'claude', 'copilot', 'cursor', 'kimi'] });
  const cards = document.getElementById('quota-cards');
  const section = provider => cards.querySelector(`[data-provider-section="${provider}"]`);
  assert.equal(section('antigravity').style.order, '0');
  assert.equal(section('codex').style.order, '1');

  // Copilot and Antigravity start hidden until available; make Antigravity visible.
  send({ type: 'quotas:profile', snapshot: { provider: 'antigravity', status: 'available', observedAt: '2026-12-09T12:00:00Z', windows: [] } });
  const toggle = document.getElementById('toggle-reorder-providers');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(cards.classList.contains('is-reordering'), true);
  assert.equal(section('antigravity').querySelector('[data-direction="-1"]').disabled, true);
  assert.equal(section('codex').querySelector('[data-direction="-1"]').disabled, false);

  section('codex').querySelector('[data-direction="-1"]').click();
  assert.deepEqual(requests.at(-1), {
    type: 'ui:setProviderOrder',
    order: ['codex', 'antigravity', 'claude', 'copilot', 'cursor', 'kimi'],
  });
  assert.equal(section('codex').style.order, '0');
  assert.equal(section('antigravity').style.order, '1');
});

test('Live sorts active sessions first, expires stale active sessions, and formats actual token context', async t => {
  const { sessionRows } = require('../dist/shared/sessions');
  const { readSessions } = require('../dist/runtime/live');
  const { tempDirectory } = require('./helpers/fixture.cjs');

  const rows = sessionRows([
    { schemaVersion: 1, provider: 'antigravity', sessionId: 'old-active', kind: 'agent.active', sourceEvent: 'PreInvocation', occurredAt: '2026-12-09T10:00:00Z' },
    { schemaVersion: 1, provider: 'codex', sessionId: 'newer-finished', kind: 'agent.finished', sourceEvent: 'Stop', occurredAt: '2026-12-09T10:05:00Z' },
  ]);
  assert.deepEqual(rows.map(row => row.sessionId), ['old-active', 'newer-finished']);

  const home = await tempDirectory(t, 'AgentDeck stale active ');
  const staleAt = '2026-12-09T10:00:00Z';
  const freshAt = '2026-12-09T12:20:00Z';
  const now = Date.parse('2026-12-09T12:30:00Z');
  const read = await readSessions(home, [
    { provider: 'antigravity', sessionId: 'stale', status: 'active', startedAt: staleAt, last: { kind: 'agent.active', sourceEvent: 'PreInvocation', occurredAt: staleAt } },
    { provider: 'codex', sessionId: 'fresh', status: 'active', startedAt: freshAt, last: { kind: 'agent.active', sourceEvent: 'turn_started', occurredAt: freshAt } },
  ], { read: async () => [] }, () => now);
  assert.equal(read.find(row => row.sessionId === 'fresh')?.status, 'active');
  assert.equal(read.find(row => row.sessionId === 'stale')?.status, 'ended');
  assert.deepEqual(read.map(row => row.sessionId), ['fresh', 'stale']);

  const { document, send, click } = await sidebar(t);
  click('tab-live');
  send({
    type: 'live:update',
    activeCount: 2,
    rows: [
      { provider: 'antigravity', sessionId: 'agy-1m', status: 'active', startedAt: observedAt, dismissibleAt: Infinity, contextUsedTokens: 112_400, contextWindowTokens: 1_000_000, contextPercent: 11.2, last: { kind: 'agent.active', sourceEvent: 'PreInvocation', occurredAt: observedAt } },
      { provider: 'codex', sessionId: 'codex-828k', status: 'active', startedAt: observedAt, dismissibleAt: Infinity, contextUsedTokens: 179_100, contextWindowTokens: 828_400, contextPercent: 21.6, last: { kind: 'agent.active', sourceEvent: 'turn_started', occurredAt: observedAt } },
      { provider: 'claude', sessionId: 'claude-pct', status: 'finished', startedAt: observedAt, dismissibleAt: 0, contextPercent: 15.4, last: { kind: 'agent.finished', sourceEvent: 'Stop', occurredAt: observedAt } },
    ],
    tree: [
      { key: 'antigravity:agy-1m', children: [] },
      { key: 'codex:codex-828k', children: [] },
      { key: 'claude:claude-pct', children: [] },
    ],
  });
  const list = document.getElementById('live-sessions');
  assert.match(list.querySelector('[data-session="antigravity:agy-1m"]').textContent, /Ctx 112\.4K \/ 1M/);
  assert.match(list.querySelector('[data-session="codex:codex-828k"]').textContent, /Ctx 179\.1K \/ 828\.4K/);
  assert.match(list.querySelector('[data-session="claude:claude-pct"]').textContent, /Ctx 15%/);
});
