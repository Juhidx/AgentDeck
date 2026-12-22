const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { mkdir, readdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');
const { tempDirectory } = require('./helpers/fixture.cjs');

const { UsageInsightEngine } = require('../dist/runtime/analytics/insights.js');
const { AdviceFeedbackStore, AdviceOrchestrator } = require('../dist/runtime/analytics/advice.js');
const { AnalyticsMaintenance } = require('../dist/runtime/analytics/maintenance.js');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences.js');
const { parseAnalyticsWebviewMessage } = require('../dist/shared/analytics-rpc.js');

const nowMs = Date.parse('2026-12-13T16:30:00.000Z');

function codexSnapshot() {
  return {
    provider: 'codex',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    updatedAt: '2026-12-13T16:00:00.000Z',
    buckets: {
      '2026-12-11T10': {
        turns: 10, sessions: 2, inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 30_000,
        reasoningTokens: 14_000, toolCalls: 40, patchCalls: 4, postPatchToolCalls: 28, compactions: 3,
        pricedTokens: 120_000, totalTokens: 120_000, costUsd: 1.5,
        byModel: { 'gpt-5.4': { tokens: 120_000, costUsd: 1.5, turns: 10, effort: 'high' } },
      },
      '2026-12-12T10': {
        turns: 12, sessions: 2, inputTokens: 140_000, outputTokens: 25_000, cacheReadTokens: 50_000,
        reasoningTokens: 16_000, toolCalls: 48, patchCalls: 5, postPatchToolCalls: 32, compactions: 3,
        pricedTokens: 165_000, totalTokens: 165_000, costUsd: 2.1,
        byModel: { 'gpt-5.4': { tokens: 165_000, costUsd: 2.1, turns: 12, effort: 'xhigh' } },
      },
      '2026-12-13T14': {
        turns: 4, sessions: 1, inputTokens: 40_000, outputTokens: 8_000, cacheReadTokens: 15_000,
        reasoningTokens: 4_000, toolCalls: 12, patchCalls: 2, postPatchToolCalls: 8, compactions: 1,
        pricedTokens: 48_000, totalTokens: 48_000, costUsd: 0.6,
        byModel: { 'gpt-5.4': { tokens: 48_000, costUsd: 0.6, turns: 4, effort: 'medium' } },
      },
    },
    sessionRows: [
      {
        sessionKey: 'a'.repeat(64), role: 'root', startedAt: '2026-12-12T09:00:00.000Z', lastActiveAt: '2026-12-12T10:30:00.000Z',
        usage: {
          turns: 10, sessions: 1, inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 40_000,
          pricedTokens: 120_000, totalTokens: 120_000, costUsd: 1.4, byModel: { 'gpt-5.4': { tokens: 120_000, costUsd: 1.4, turns: 10, effort: 'high' } },
        },
      },
      {
        sessionKey: 'b'.repeat(64), role: 'subagent', parentSessionKey: 'a'.repeat(64),
        startedAt: '2026-12-12T09:10:00.000Z', lastActiveAt: '2026-12-12T10:20:00.000Z',
        usage: {
          turns: 8, sessions: 1, inputTokens: 90_000, outputTokens: 15_000, cacheReadTokens: 20_000,
          pricedTokens: 105_000, totalTokens: 105_000, costUsd: 1.2, byModel: { 'gpt-5.4': { tokens: 105_000, costUsd: 1.2, turns: 8, effort: 'high' } },
        },
      },
      {
        sessionKey: 'c'.repeat(64), role: 'approval-reviewer', parentSessionKey: 'a'.repeat(64),
        startedAt: '2026-12-12T09:15:00.000Z', lastActiveAt: '2026-12-12T10:25:00.000Z',
        usage: {
          turns: 4, sessions: 1, inputTokens: 50_000, outputTokens: 8_000, cacheReadTokens: 15_000,
          pricedTokens: 58_000, totalTokens: 58_000, costUsd: 0.7, byModel: { 'gpt-5.4': { tokens: 58_000, costUsd: 0.7, turns: 4, effort: 'medium' } },
        },
      },
    ],
  };
}

function claudeSnapshot() {
  return {
    provider: 'claude',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: true, branches: true, quotaHistory: false },
    updatedAt: '2026-12-13T16:00:00.000Z',
    buckets: {
      '2026-12-11T10': {
        turns: 10, sessions: 1, inputTokens: 20_000, outputTokens: 12_000, cacheReadTokens: 180_000,
        cacheWrite5mTokens: 40_000, cacheWrite1hTokens: 10_000,
        pricedTokens: 262_000, totalTokens: 262_000, costUsd: 1.2,
        byModel: {
          'claude-sonnet-4-6': {
            tokens: 262_000, costUsd: 1.2, turns: 10,
            pricingTokens: { freshInput: 20_000, cacheRead: 180_000, output: 12_000, cacheWrite5m: 40_000, cacheWrite1h: 10_000 },
          },
        },
      },
      '2026-12-12T10': {
        turns: 8, sessions: 1, inputTokens: 30_000, outputTokens: 15_000, cacheReadTokens: 60_000,
        cacheWrite5mTokens: 50_000, cacheWrite1hTokens: 5_000,
        pricedTokens: 160_000, totalTokens: 160_000, costUsd: 1.8,
        byModel: {
          'claude-opus-4-6': {
            tokens: 160_000, costUsd: 1.8, turns: 8,
            pricingTokens: { freshInput: 30_000, cacheRead: 60_000, output: 15_000, cacheWrite5m: 50_000, cacheWrite1h: 5_000 },
          },
        },
      },
      '2026-12-13T14': {
        turns: 5, sessions: 1, inputTokens: 15_000, outputTokens: 10_000, cacheReadTokens: 100_000,
        cacheWrite5mTokens: 20_000,
        pricedTokens: 145_000, totalTokens: 145_000, costUsd: 0.9,
        byModel: {
          'claude-sonnet-4-6': {
            tokens: 145_000, costUsd: 0.9, turns: 5,
            pricingTokens: { freshInput: 15_000, cacheRead: 100_000, output: 10_000, cacheWrite5m: 20_000 },
          },
        },
        byProjectHandle: {
          proj1: { label: 'AgentDeck', tokens: 120_000, costUsd: 0.75, turns: 4, pricedTokens: 120_000 },
          proj2: { label: 'docs-site', tokens: 25_000, costUsd: 0.15, turns: 1, pricedTokens: 25_000 },
        },
      },
    },
    sessionRows: [
      {
        sessionKey: 'd'.repeat(32), role: 'root', startedAt: '2026-12-13T13:00:00.000Z', lastActiveAt: '2026-12-13T14:30:00.000Z',
        usage: {
          turns: 5, sessions: 1, inputTokens: 15_000, outputTokens: 10_000, cacheReadTokens: 100_000,
          cacheWrite5mTokens: 20_000, pricedTokens: 145_000, totalTokens: 145_000, costUsd: 0.9,
          byModel: { 'claude-sonnet-4-6': { tokens: 145_000, costUsd: 0.9, turns: 5 } },
        },
      },
    ],
    claudeTurns: [{ sessionKey: 'd'.repeat(32), turnKey: 'e'.repeat(32), observedAt: '2026-12-13T14:00:00.000Z',
      model: 'claude-sonnet-4-6', tokens: 500, pricedTokens: 500, costUsd: 0.02, driver: 'Output' }],
    branchRows: [
      { handle: 'br1', label: 'feat/h4', projectLabel: 'AgentDeck', firstActiveAt: '2026-12-12T10:00:00.000Z',
        lastActiveAt: '2026-12-13T14:00:00.000Z', turns: 12, tokens: 240_000, pricedTokens: 240_000, costUsd: 1.9 },
    ],
    workflowRows: [
      {
        handle: 'wf1234567890abcdef', firstActiveAt: '2026-12-12T10:00:00.000Z', lastActiveAt: '2026-12-13T14:00:00.000Z',
        turns: 8, tokens: 150_000, pricedTokens: 150_000, costUsd: 1.1,
        agents: [
          { handle: 'ag1234567890abcdef', firstActiveAt: '2026-12-12T10:00:00.000Z', lastActiveAt: '2026-12-13T14:00:00.000Z',
            turns: 8, tokens: 150_000, pricedTokens: 150_000, costUsd: 1.1 },
        ],
      },
    ],
    contentAttribution: {
      buckets: {},
      calibrated: true,
      totalTokens: 100_000,
      categories: {
        prompts: 18_000, toolResults: 42_000, assistantText: 15_000, thinking: 10_000,
        toolCalls: 8_000, skills: 4_000, frameworkOverhead: 3_000,
      },
    },
  };
}

test('UsageInsightEngine evaluates all 5 Codex structural rules with evidence and constraints', () => {
  const engine = new UsageInsightEngine(() => nowMs);
  assert.equal(engine.analyze(codexSnapshot()).diagnostics, undefined);
  const report = engine.analyze(codexSnapshot(), { period: '30d', timeZone: 'UTC',
    preferences: { ...defaultAnalyticsPreferences(), showUsageDiagnostics: true } });
  const rules = report.rules.map(rule => rule.rule);
  assert.deepEqual(rules, [
    'multi-agent-share',
    'effort-comparison',
    'post-patch-tool-intensity',
    'cache-context',
    'approval-reviewer-share',
  ]);
  for (const rule of report.rules) {
    assert.ok(Object.keys(rule.evidence).length > 0, `Rule ${rule.rule} must include evidence`);
    assert.ok(rule.constraintPrompt && rule.constraintPrompt.length > 20, `Rule ${rule.rule} must include constraintPrompt`);
  }
  assert.ok(report.diagnostics);
  assert.equal(report.diagnostics.activeHours, 1);
  assert.equal(report.diagnostics.elapsedHourOutputTokensPerHour, 8_000);
  assert.equal(report.diagnostics.closedDayDeltas.length, 1);
  assert.equal(report.diagnostics.closedDayDeltas[0].model, 'gpt-5.4');
});

test('UsageInsightEngine computes Claude calibrated content, efficiency, attribution, 5 experimental insights, and costliest turns', () => {
  const engine = new UsageInsightEngine(() => nowMs);
  assert.equal(engine.analyze(claudeSnapshot()).claudeCostliestTurns, undefined);
  const report = engine.analyze(claudeSnapshot(), { period: '30d', timeZone: 'UTC',
    preferences: { ...defaultAnalyticsPreferences(), enableContentAnalysis: true, calibrateContentFigures: true, showCostliestTurns: true } });
  assert.ok(report.claudeEfficiency);
  assert.ok(report.claudeEfficiency.costPerMessageUsd > 0);
  assert.ok(report.claudeEfficiency.realizedCacheSavingsUsd > 0);
  assert.ok(report.claudeEfficiency.empiricalCacheWarmthMinutes !== null);

  assert.ok(report.claudeTodayAttribution && report.claudeTodayAttribution.length === 2);
  assert.ok(report.claudeTodayAttribution.every(item => item.sharePercent >= 5));

  const rules = report.rules.map(rule => rule.rule);
  assert.deepEqual(rules, [
    'cache-churn-bill',
    'cache-warmth-by-model',
    'big-oneshot-turns',
    'active-hours-24h',
    'skill-roi',
  ]);
  assert.ok(report.claudeCostliestTurns && report.claudeCostliestTurns.length === 1);
  assert.equal(report.claudeCostliestTurns[0].model, 'claude-sonnet-4-6');
});

test('UsageInsightEngine summarizes Antigravity efficiency and emits zero fabricated rules for degraded providers', () => {
  const engine = new UsageInsightEngine(() => nowMs);
  const agReport = engine.analyze({
    provider: 'antigravity',
    capabilities: { tokens: true, costs: true, sessions: true, projects: true, content: false, branches: false, quotaHistory: false },
    buckets: {
      '2026-12-13T10': {
        turns: 6, sessions: 2, inputTokens: 20_000, outputTokens: 5_000, cacheReadTokens: 60_000,
        pricedTokens: 85_000, totalTokens: 85_000, costUsd: 0.4,
        byModel: { 'gemini-2.5-pro': { tokens: 85_000, costUsd: 0.4, turns: 6, effort: 'high' } },
      },
    },
    sessionRows: [],
  }, { period: '30d', timeZone: 'UTC' });
  assert.ok(agReport.antigravitySummary);
  assert.equal(agReport.antigravitySummary.cacheHitRatio, 75);
  assert.equal(agReport.rules.length, 2);

  const degraded = engine.analyze({
    provider: 'cursor',
    capabilities: { tokens: false, costs: false, sessions: false, projects: false, content: false, branches: false, quotaHistory: false },
    activity: { sessions: 3, turns: 9 },
  }, { period: '30d', timeZone: 'UTC' });
  assert.deepEqual(degraded.rules, []);
  assert.equal(degraded.claudeEfficiency, undefined);
});

test('AdviceOrchestrator enforces WeakMap seal, exact-byte transmission, consent/revision invalidation, and SecretStorage isolation', async () => {
  const engine = new UsageInsightEngine(() => nowMs);
  const report = engine.analyze(codexSnapshot(), { period: '30d', timeZone: 'UTC' });
  const secretValue = 'sk-ant-secret-do-not-leak-12345';
  let storedKey = secretValue;
  const secrets = {
    get: async () => storedKey,
    set: async v => { storedKey = v; },
    delete: async () => { storedKey = undefined; },
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        content: [{
          type: 'text',
          text: JSON.stringify({
            recommendations: [{
              id: 'rec-1', title: 'Cap high reasoning on routine loops', category: 'model-effort',
              summary: 'Switch routine edit loops from xhigh to medium effort.',
              estimatedImpact: '~25% token reduction', evidenceMetrics: { highEffortShare: '85%' },
            }],
          }),
        }],
      }),
    };
  };

  const orchestrator = new AdviceOrchestrator(secrets, fetchImpl, () => nowMs);
  const disabledPrefs = defaultAnalyticsPreferences();
  assert.throws(() => orchestrator.prepare({
    provider: 'codex', mode: 'advice', includePromptSamples: false, report, preferences: disabledPrefs, sourceRevision: 1,
  }), /disabled/i);
  assert.equal(calls.length, 0);

  const enabledPrefs = {
    ...disabledPrefs,
    advice: { enabled: true, provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 1024 },
  };
  const preview = orchestrator.prepare({
    provider: 'codex', mode: 'advice', includePromptSamples: false, report, preferences: enabledPrefs, sourceRevision: 5,
  });
  assert.equal(preview.includesPromptSamples, false);
  assert.ok(!preview.bodyJson.includes(secretValue));

  // Stale dataRevision must invalidate with zero network calls.
  const stale = await orchestrator.send(preview.sealId, enabledPrefs, 6);
  assert.equal(stale.status, 'invalidated');
  assert.equal(calls.length, 0);

  // Consent change must invalidate with zero network calls.
  const preview2 = orchestrator.prepare({
    provider: 'codex', mode: 'optimizer', includePromptSamples: false, report, preferences: enabledPrefs, sourceRevision: 6,
  });
  orchestrator.invalidateConsent();
  const consentChanged = await orchestrator.send(preview2.sealId, enabledPrefs, 6);
  assert.equal(consentChanged.status, 'invalidated');
  assert.equal(calls.length, 0);

  // Valid send transmits exact UTF-8 preview bytes byte-for-byte.
  const preview3 = orchestrator.prepare({
    provider: 'codex', mode: 'advice', includePromptSamples: false, report, preferences: enabledPrefs, sourceRevision: 7,
  });
  const ok = await orchestrator.send(preview3.sealId, enabledPrefs, 7);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.recommendations?.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers['x-api-key'], secretValue);
  assert.equal(createHash('sha256').update(calls[0].body).digest('hex'), preview3.sha256);
  assert.equal(calls[0].body.toString('utf8'), preview3.bodyJson);

  // Single-use seal: replay must be invalidated with zero network calls.
  const replay = await orchestrator.send(preview3.sealId, enabledPrefs, 7);
  assert.equal(replay.status, 'invalidated');
  assert.equal(calls.length, 1);
});

test('AdviceFeedbackStore persists bounded feedback, computes effectiveness delta, and integrates with AnalyticsMaintenance', async t => {
  const home = await tempDirectory(t, 'agentdeck-h4-');
  const dir = join(home, 'analytics');
  const store = new AdviceFeedbackStore(dir, () => nowMs);

  await store.record({
    adviceId: 'rec-1', provider: 'claude', category: 'cache', verdict: 'applied', baselineCostPerTurn: 0.4,
  });
  await store.record({
    adviceId: 'rec-2', provider: 'claude', category: 'workflow', verdict: 'snooze', snoozeDays: 7,
  });
  const summary = await store.summary({ provider: 'claude', costPerTurn: 0.3 });
  assert.equal(summary.appliedCount, 1);
  assert.deepEqual(summary.snoozedIds, ['rec-2']);
  assert.deepEqual(summary.comparableDelta, {
    metric: 'Cost / turn (USD)', before: 0.4, after: 0.3, changePercent: -25,
  });

  const maintenance = new AnalyticsMaintenance(dir);
  const inventory = await maintenance.inventory();
  assert.ok(inventory.some(entry => entry.category === 'advice' && entry.count === 1));

  // Verify zero secret strings in analytics directory.
  const raw = await readFile(join(dir, 'advice-feedback.json'), 'utf8');
  assert.ok(!raw.includes('sk-ant'));

  const cleared = await maintenance.clear({ category: 'advice' });
  assert.equal(cleared, 1);
  const after = await maintenance.inventory();
  assert.ok(!after.some(entry => entry.category === 'advice'));

  // Corrupt quarantine recovery.
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'advice-feedback.json'), '{not-valid-json');
  const recovered = await store.load();
  assert.deepEqual(recovered, []);
  const files = await readdir(dir);
  assert.ok(files.some(name => name.startsWith('advice-feedback.json.corrupt-')));
});

test('CLI agentdeck analytics insights runs deterministically with zero BYOK network calls', async t => {
  const home = await tempDirectory(t, 'agentdeck-h4-');
  const env = { ...process.env, AGENTDECK_HOME: home, CODEX_HOME: join(home, 'codex'), CLAUDE_CONFIG_DIR: join(home, 'claude'), ANTIGRAVITY_HOME: join(home, 'agy') };
  const stdout = execFileSync(process.execPath, [
    join(__dirname, '..', 'dist', 'runtime', 'cli.js'),
    'analytics', 'insights', '--provider', 'codex', '--json',
  ], { env, encoding: 'utf8' });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.providers.length, 1);
  assert.equal(parsed.providers[0].provider, 'codex');
  assert.ok(parsed.providers[0].insights);
  assert.ok(Array.isArray(parsed.providers[0].insights.rules));
});

test('parseAnalyticsWebviewMessage validates H4 advice RPC and rejects malformed payloads', () => {
  assert.deepEqual(
    parseAnalyticsWebviewMessage({ type: 'analytics:prepareAdvice', provider: 'codex', mode: 'optimizer', includePromptSamples: false }),
    { type: 'analytics:prepareAdvice', provider: 'codex', mode: 'optimizer', includePromptSamples: false },
  );
  assert.equal(parseAnalyticsWebviewMessage({ type: 'analytics:prepareAdvice', provider: 'codex', mode: 'evil', includePromptSamples: false }), undefined);
  assert.deepEqual(
    parseAnalyticsWebviewMessage({ type: 'analytics:sendAdvice', sealId: 'a'.repeat(32) }),
    { type: 'analytics:sendAdvice', sealId: 'a'.repeat(32) },
  );
  assert.equal(parseAnalyticsWebviewMessage({ type: 'analytics:sendAdvice', sealId: 'not-hex!' }), undefined);
  assert.deepEqual(
    parseAnalyticsWebviewMessage({ type: 'analytics:feedbackAdvice', adviceId: 'rec-1', verdict: 'snooze', snoozeDays: 7 }),
    { type: 'analytics:feedbackAdvice', adviceId: 'rec-1', verdict: 'snooze', snoozeDays: 7 },
  );
  assert.equal(parseAnalyticsWebviewMessage({ type: 'analytics:feedbackAdvice', adviceId: 'rec-1', verdict: 'snooze', snoozeDays: 999 }), undefined);
  assert.deepEqual(
    parseAnalyticsWebviewMessage({ type: 'analytics:dataAction', action: 'clearByokKey' }),
    { type: 'analytics:dataAction', action: 'clearByokKey' },
  );
});

test('InsightsView and BranchesView render through bundled AnalyticsExplorer in JSDOM', () => {
  const bundle = readFileSync(join(__dirname, '..', 'media', 'analytics', 'analytics.js'), 'utf8');
  const html = `<!doctype html><html><body><main>
    <header class="analytics-header"><h1>Usage Analytics</h1><div class="analytics-actions">
      <p id="status" role="status"></p><button id="refresh" type="button" disabled>Refresh</button>
      <button id="cancel" type="button" disabled>Pause</button></div></header>
    <div id="providers" role="tablist"></div><div id="accounts" role="group" hidden></div><p id="account-scope" hidden></p>
    <section id="provider-panel" role="tabpanel"><div id="view-tabs" role="tablist" hidden></div><section id="analytics-view"></section></section>
  </main></body></html>`;
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://fixture.invalid/' });
  try {
    const sent = [];
    dom.window.acquireVsCodeApi = () => ({
      setState: () => {},
      postMessage: message => sent.push(structuredClone(message)),
    });
    dom.window.eval(bundle);
    const claude = claudeSnapshot();
    const codex = codexSnapshot();
    const prefs = { ...defaultAnalyticsPreferences(), enableContentAnalysis: true, calibrateContentFigures: true };
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: {
        type: 'analytics:init',
        activeProvider: 'claude',
        activeAccountId: 'all',
        activeTab: 'insights',
        accountsByProvider: { codex: [], claude: [], antigravity: [] },
        snapshots: { claude, codex },
        preferences: prefs,
        capabilities: { claude: claude.capabilities, codex: codex.capabilities },
      },
    }));
    const text = dom.window.document.getElementById('analytics-view').textContent;
    assert.match(text, /Content Token Breakdown \(Calibrated\)/);
    assert.match(text, /Realized Cache Savings/);
    assert.match(text, /Off by Default/);

    // Switch to Branches tab (Claude-only)
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'analytics:navigate', tab: 'branches' },
    }));
    const branchText = dom.window.document.getElementById('analytics-view').textContent;
    assert.match(branchText, /feat\/h4/);
    assert.match(branchText, /wf1234567890/);
  } finally {
    dom.window.close();
  }
});
