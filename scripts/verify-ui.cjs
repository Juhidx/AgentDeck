/* global window, document, scrollY, scrollTo */
const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright-core');
const { extractVsix } = require('./extract-vsix.cjs');
const { cleanupOptions } = require('../test/helpers/fixture.cjs');
const { dashboardHtml } = require('../dist/extension/dashboard-html');
const { analyticsHtml } = require('../dist/extension/analytics-html');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences');
const { emptyUsageBucket } = require('../dist/shared/analytics-buckets');

const origin = 'https://fixture.invalid';
const observedAt = new Date().toISOString();
const day = observedAt.slice(0, 10);
const accounts = ['Studio', 'Personal'].map((label, index) => ({
  provider: 'codex', label, accountId: 'acct_' + index, isActive: !index, storageMode: 'vault-file',
  authState: 'ok', resetGrantCount: 0, weeklyReadings: [{ observedAt: Date.now(), resetsAt: Date.now() + 86400000, usedPercent: 36 }],
}));
const cards = accounts.map(({ accountId, label, isActive }) => ({
  provider: 'codex', accountId, accountLabel: label, isActive, status: 'available', observedAt,
  windows: [300, 10080].map((durationMinutes, i) => ({ kind: i ? 'secondary' : 'primary', durationMinutes,
    resetsAt: new Date(Date.now() + durationMinutes * 30000).toISOString(), usedPercent: i ? 36 : 52 })),
}));
const usage = { ...emptyUsageBucket(), inputTokens: 14000, outputTokens: 6000, turns: 2, totalTokens: 20000,
  pricedTokens: 20000, costUsd: 1.5, byModel: { fixture: { tokens: 20000, turns: 2, costUsd: 1.5 } },
  byProjectHandle: { sample: { label: 'Studio', tokens: 20000, turns: 2, costUsd: 1.5 } } };
const snapshots = Object.fromEntries(['codex', 'claude', 'antigravity'].map(provider => [provider, {
  provider, capabilities: { tokens: true, costs: true, sessions: true, projects: true },
  buckets: { [day + 'T09']: usage }, sessionRows: [{ sessionKey: 'a'.repeat(64), role: 'root', lastActiveAt: observedAt,
    startedAt: observedAt, usage }],
}]));
const init = { type: 'analytics:init', activeProvider: 'codex', activeAccountId: 'all', activeTab: 'today',
  snapshots, accountsByProvider: { codex: accounts, claude: [], antigravity: [] },
  preferences: { ...defaultAnalyticsPreferences(), timeZone: 'UTC' } };

async function send(page, data) {
  return page.evaluate(message => {
    const start = performance.now();
    window.dispatchEvent(new MessageEvent('message', { data: message }));
    document.body.getBoundingClientRect();
    return performance.now() - start;
  }, data);
}

async function capture(page, folder, name) {
  const required = {
    loading: '#tab-quotas', quotas: '.quota-card-toggle[aria-expanded=true]',
    collapsed: '.quota-card-toggle[aria-expanded=false]', accounts: '#managed-accounts li',
    error: '#quotas', empty: '#live', live: '.live-session-card', workers: '.worker-card',
    alerts: '.alert-list li', relay: '.relay-job', today: '.kpi-strip', projects: '.projects-view',
    insights: '.insights-split', export: '.export-workspace', compare: '.compare-card',
  };
  await page.locator(required[name]).first().waitFor({ state: 'visible' });
  const size = page.viewportSize();
  const result = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    brokenTabs: [...document.querySelectorAll('[role=tab]')].filter(tab =>
      tab.getClientRects().length && (!tab.textContent.trim() || !document.getElementById(tab.getAttribute('aria-controls'))))
      .map(tab => tab.id),
  }));
  assert.ok(result.overflow <= 1, name + ' overflow by ' + result.overflow + ' px');
  assert.deepEqual(result.brokenTabs, [], name);
  await page.screenshot({ path: join(folder, name + '-' + page.theme + '-' + size.width + '.png'), fullPage: true });
}

async function dashboard(page, folder) {
  await page.goto(origin + '/sidebar');
  await page.getByRole('button', { name: 'Refresh all providers and accounts' }).waitFor();
  await capture(page, folder, 'loading');
  await send(page, { type: 'ui:analyticsEnabled', enabled: true });
  await send(page, { type: 'quotas:update', cards });
  const toggle = page.locator('.quota-card-toggle:visible').first();
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  await capture(page, folder, 'quotas');
  await toggle.press('Enter');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await capture(page, folder, 'collapsed');
  await page.locator('#open-accounts').click();
  const request = await page.evaluate(() => window.requests.findLast(row => row.type === 'accounts:read'));
  await send(page, { ...request, type: 'accounts:details', status: 'available', accounts, backups: [] });
  await capture(page, folder, 'accounts');
  await page.locator('#back-to-quotas').click();
  await send(page, { type: 'quotas:update', cards: [{ ...cards[0], windows: [], status: 'unreadable', code: 'EBUSY' }] });
  assert.match(await page.locator('#quotas').innerText(), /EBUSY/);
  assert.equal(await page.getByRole('button', { name: 'Refresh all providers and accounts' }).isEnabled(), true);
  await capture(page, folder, 'error');
  await page.locator('#tab-quotas').press('ArrowRight');
  assert.equal(await page.locator('#tab-live').getAttribute('aria-selected'), 'true');
  await send(page, { type: 'live:update', rows: [], tree: [], activeCount: 0 });
  assert.match(await page.locator('#live').innerText(), /No recent/);
  await capture(page, folder, 'empty');
  const rows = ['codex', 'claude'].map((provider, i) => ({ provider, sessionId: 'fixture' + i,
    status: 'active', startedAt: observedAt, projectLabel: 'Studio', last: { kind: 'agent.active', sourceEvent: 'Start', occurredAt: observedAt } }));
  await send(page, { type: 'live:update', rows, tree: [{ key: 'codex:fixture0', children: [{ key: 'claude:fixture1', children: [] }] }], activeCount: 2 });
  await capture(page, folder, 'live');
  await page.locator('.live-session-card summary').first().press('Enter');
  await page.locator('.worker-card').first().waitFor();
  await capture(page, folder, 'workers');
  await page.locator('#tab-alerts').click();
  await send(page, { type: 'alerts:update', snapshot: { settings: { sound: false, relayJob: true, minimumDurationSeconds: 0 },
    history: [{ id: 'done', category: 'completion', delivery: 'sent', event: { provider: 'codex', kind: 'agent.finished', occurredAt: observedAt } }] } });
  await capture(page, folder, 'alerts');
  await page.locator('#tab-relay').click();
  await send(page, { type: 'relay:update', status: 'available', jobs: [{ provider: 'claude', parentProvider: 'codex',
    jobId: 'b'.repeat(16), status: 'running', startedAt: observedAt, lastHeartbeatAt: observedAt, workdirLabel: 'Studio',
    timeoutSeconds: 0, quiescence: { state: 'active' } }] });
  await capture(page, folder, 'relay');
}

async function explorer(page, folder) {
  await page.goto(origin + '/explorer');
  const elapsed = await page.evaluate(message => new Promise(resolve => {
    const start = performance.now();
    window.dispatchEvent(new MessageEvent('message', { data: message }));
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve(performance.now() - start)));
  }), init);
  await page.getByRole('tab', { name: 'Today', exact: true, selected: true }).waitFor();
  console.log('Cached init through first paint (ms)', elapsed.toFixed(1));
  assert.ok(elapsed < 100);
  await capture(page, folder, 'today');
  for (const [provider, tab] of [['claude', 'projects'], ['claude', 'insights'], ['claude', 'export'], ['compare', 'today']]) {
    await send(page, { type: 'analytics:navigate', provider, tab });
    await capture(page, folder, provider === 'compare' ? 'compare' : tab);
  }
  await send(page, { type: 'analytics:navigate', provider: 'codex', tab: 'sessions' });
  const input = page.locator('#analytics-view input').first();
  await page.getByRole('searchbox', { name: /Search sessions/ }).or(page.getByRole('textbox', { name: /Search sessions/ })).first().waitFor();
  await input.fill('fixture');
  await input.evaluate(node => node.setSelectionRange(1, 4));
  await send(page, { type: 'analytics:snapshot', provider: 'codex', snapshot: snapshots.codex, dataRevision: 1 });
  assert.deepEqual(await input.evaluate(node => [node === document.activeElement, node.selectionStart, node.selectionEnd]), [true, 1, 4]);
  await send(page, { type: 'analytics:navigate', tab: 'export' });
  const detail = page.locator('#analytics-view details').first();
  await detail.locator('summary').click();
  const y = await page.evaluate(() => { scrollTo(0, 125); return scrollY; });
  assert.ok(y > 0);
  await send(page, { type: 'analytics:snapshot', provider: 'codex', snapshot: snapshots.codex, dataRevision: 2 });
  await page.waitForTimeout(170);
  assert.ok(await detail.evaluate(node => node.open));
  assert.equal(await page.evaluate(() => scrollY), y);
  await send(page, { type: 'analytics:navigate', tab: 'today' });
  for (const continuous of [false, true]) {
    const delay = await page.evaluate(([keepScrolling, snapshot]) => new Promise((resolve, reject) => {
      const area = document.getElementById('analytics-view');
      const start = performance.now();
      const scroll = () => window.dispatchEvent(new window.Event('scroll'));
      const timer = keepScrolling ? setInterval(scroll, 30) : undefined;
      const observer = new window.MutationObserver(() => {
        if (!area.textContent.includes('sample-' + keepScrolling)) return;
        observer.disconnect();
        clearInterval(timer);
        resolve(performance.now() - start);
      });
      setTimeout(() => reject(new Error('Patch timeout')), 1500);
      observer.observe(area, { childList: true, characterData: true, subtree: true });
      scroll();
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'analytics:snapshot', provider: 'codex',
        snapshot } }));
    }), [continuous, { ...snapshots.codex, buckets: { [day + 'T09']: { ...usage, byModel: { ['sample-' + continuous]: usage.byModel.fixture } } } }]);
    console.log('Deferred patch (ms)', delay.toFixed(1));
    assert.ok(delay >= (continuous ? 495 : 115) && delay < (continuous ? 600 : 220));
  }
}

async function main() {
  const folder = await mkdtemp(join(tmpdir(), 'AgentDeck-release-'));
  const root = join(folder, 'extension');
  let browser;
  const errors = [];
  try {
    await extractVsix(join(__dirname, '../dist/agentdeck.vsix'), root);
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    console.log('Chrome', browser.version(), process.platform, folder);
    const files = new Map([
      ['/sidebar', dashboardHtml(origin, '/media/modules/dashboard.js', '/media/dashboard.css')],
      ['/explorer', analyticsHtml(origin, '/media/analytics/analytics.js', '/media/analytics/analytics.css')],
    ]);
    for (const path of ['modules/dashboard.js', 'dashboard.css', 'analytics/analytics.js', 'analytics/analytics.css']) {
      files.set('/media/' + path, await readFile(join(root, 'media', path), 'utf8'));
    }
    for (const [width, theme] of [[420, 'dark'], [280, 'light'], [340, 'forced'], [1150, 'dark'], [500, 'light'], [500, 'forced']]) {
      const page = await browser.newPage({ viewport: { width, height: 620 }, forcedColors: theme === 'forced' ? 'active' : 'none',
        colorScheme: theme === 'light' ? 'light' : 'dark' });
      page.theme = theme;
      page.setDefaultTimeout(3500);
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin || !files.has(url.pathname)) return route.abort();
        const contentType = url.pathname.endsWith('.js') ? 'text/javascript' : url.pathname.endsWith('.css') ? 'text/css' : 'text/html';
        return route.fulfill({ contentType, body: files.get(url.pathname) });
      });
      await page.addInitScript(mode => {
        window.requests = [];
        window.acquireVsCodeApi = () => ({ getState() {}, setState() {}, postMessage: message => window.requests.push(message) });
        document.addEventListener('DOMContentLoaded', () => {
          const dark = mode !== 'light';
          const root = document.documentElement.style;
          root.colorScheme = dark ? 'dark' : 'light';
          root.background = dark ? '#181818' : '#fff';
          root.color = dark ? '#eee' : '#222';
          for (const name of ['foreground', 'editor-foreground', 'sideBar-foreground', 'button-secondaryForeground', 'input-foreground']) {
            root.setProperty('--vscode-' + name, root.color);
          }
          for (const name of ['sideBar-background', 'editor-background', 'input-background', 'button-secondaryBackground']) {
            root.setProperty('--vscode-' + name, dark ? '#242424' : '#f3f3f3');
          }
          root.setProperty('--vscode-button-background', '#065eac');
          root.setProperty('--vscode-button-foreground', '#fff');
          root.setProperty('--vscode-font-family', 'Segoe UI, sans-serif');
          root.setProperty('--vscode-font-size', '13px');
        });
      }, theme);
      console.log(width, theme);
      await (width < 500 ? dashboard : explorer)(page, folder);
      await page.close();
      assert.deepEqual(errors, []);
    }
  } finally {
    try { await browser?.close(); }
    finally { await rm(root, cleanupOptions); }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
