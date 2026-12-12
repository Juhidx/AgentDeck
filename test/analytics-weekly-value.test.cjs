const assert = require('node:assert/strict');
const { join } = require('node:path');
const { test } = require('node:test');
const {
  PricingCatalog, UsageAnalyticsCoordinator, UsageAnalyticsRegistry, WeeklyValueService,
} = require('../dist/runtime/analytics');
const { emptyUsageBucket } = require('../dist/shared/analytics-buckets');
const { QuotaHistory } = require('../dist/runtime/quota-history');
const { AnalyticsQuotaEvidence } = require('../dist/runtime/analytics/quota-evidence');
const { json } = require('../dist/runtime/files');
const { tempDirectory, withEnvOverrides } = require('./helpers/fixture.cjs');

const now = Date.parse('2026-04-04T20:00:00Z');
const reset = '2026-04-06T09:00:00.000Z';

function usage(model, tokens, category = 'output') {
  return {
    ...emptyUsageBucket(), totalTokens: tokens, pricedTokens: tokens, costUsd: 99,
    byModel: {
      [model]: { tokens, turns: 1, costUsd: 99, pricingTokens: { freshInput: 0, output: 0, cacheRead: 0, [category]: tokens } },
    },
  };
}

function quota(provider, observedAt, usedPercent, options = {}) {
  const { resetsAt = reset, pool, durationMinutes = 10_080 } = options;
  return { provider, observedAt, status: 'available',
    windows: [{ kind: 'secondary', usedPercent, durationMinutes, resetsAt, ...(pool && { pool }) }] };
}

test('Weekly Value uses exact prices from cached usage and isolates the account and profile guard', async t => {
  const home = await tempDirectory(t, 'AgentDeck weekly value ');
  const profile = join(home, 'claude');
  withEnvOverrides(t, { CLAUDE_CONFIG_DIR: profile, AGENTDECK_HOME: home });
  const history = new QuotaHistory(home, () => now);
  const pricing = new PricingCatalog();
  pricing.updateOverrides(JSON.stringify({ 'claude-sonnet-4-5': { input: 50, output: 99 }, 'unknown-model': { input: 1, output: 1 } }));
  const service = new WeeklyValueService({ history, pricing, clock: () => now });
  const snapshot = { provider: 'claude', buckets: {
    '2026-03-31T12': usage('claude-sonnet-4-5', 1_000_000),
    '2026-04-01T10': usage('unknown-model', 500_000),
    '2026-04-02T10': usage('claude-sonnet-4-5', 1_000_000),
  } };
  let refreshes = 0;
  const coordinator = new UsageAnalyticsCoordinator(new UsageAnalyticsRegistry([
    { provider: 'claude', async refresh() { refreshes++; return snapshot; } },
  ]), service);
  t.after(() => coordinator.dispose());
  assert.equal(await coordinator.weeklyValue('claude'), undefined);
  await coordinator.refresh('claude');

  const fallback = await coordinator.weeklyValue('claude');
  assert.deepEqual(fallback.periods[0], {
    startsAt: '2026-03-30T00:00:00.000Z', endsAt: '2026-04-06T00:00:00.000Z', alignment: 'monday-utc',
    usedCost: { usd: 30, pricedTokens: 2_000_000, totalTokens: 2_500_000, pricingCoverage: 0.8 },
    boundaryApproximate: false, allowance: { status: 'usage-only' },
  });
  await history.record(quota('claude', '2026-04-01T11:00:00Z', 20), profile, 'acct_one');
  await history.record(quota('claude', '2026-04-02T10:30:00Z', 25), profile, 'acct_one');
  await history.record(quota('claude', '2026-04-02T11:00:00Z', 50), profile, 'acct_one');
  await history.record(quota('claude', '2026-04-03T11:00:00Z', 98), profile, 'acct_two');
  await history.record(quota('claude', '2026-04-03T11:00:00Z', 93), join(home, 'other'), 'acct_one');
  await history.record(quota('claude', '2026-04-03T11:00:00Z', 80), profile);

  const homeWide = await coordinator.weeklyValue('claude');
  assert.equal(homeWide.scope, 'home');
  assert.equal(homeWide.periods[0].endsAt, reset);
  assert.equal(homeWide.periods[0].allowance.status, 'usage-only');
  assert.deepEqual(await coordinator.weeklyValue('claude', 'acct_one'),
    { provider: 'claude', status: 'unavailable', reason: 'unverified-account' });
  assert.equal(refreshes, 1);
  assert.equal(snapshot.buckets['2026-03-31T12'].costUsd, 99);

  const source = { snapshot, scope: { kind: 'verified-account', provider: 'claude', profile, accountId: 'acct_one' } };
  const matched = await service.project(source, 'acct_one');
  assert.equal(matched.scope, 'verified-account');
  assert.deepEqual(matched.periods[0].allowance, { status: 'estimated', totalUsd: 60, unusedUsd: 30, evidenceCount: 2 });
  assert.equal((await service.project(source, 'acct_two')).reason, 'unverified-account');
  assert.equal((await service.project({ ...source, scope: { ...source.scope, provider: 'codex' } })).reason, 'unverified-account');
  assert.equal((await service.project({ ...source, scope: { ...source.scope, accountId: 'default' } })).reason, 'unverified-account');
  assert.equal((await service.project({ snapshot: { provider: 'copilot' }, scope: { kind: 'home' } })).reason, 'unsupported-provider');
});

test('a later-ending daily spill can overlap a quota reading before the next hourly bucket', async t => {
  const home = await tempDirectory(t, 'AgentDeck weekly overlapping buckets ');
  const scope = { kind: 'verified-account', provider: 'claude', profile: join(home, 'claude'), accountId: 'acct_one' };
  const history = new QuotaHistory(home, () => now);
  const service = new WeeklyValueService({ history, clock: () => now });
  await history.record(quota('claude', '2026-04-02T09:00:00Z', 20), scope.profile, scope.accountId);
  const snapshot = { provider: 'claude', buckets: {
    '2026-04-01T12': usage('claude-sonnet-4-5', 1_000_000),
    '2026-04-02T10': usage('claude-sonnet-4-5', 1_000_000),
    '2026-04-02': usage('claude-sonnet-4-5', 1_000_000),
  } };
  const { periods } = await service.project({ snapshot, scope });
  assert.equal(periods[0].usedCost.usd, 45);
  assert.deepEqual(periods[0].allowance, { status: 'usage-only' });
});

test('Antigravity Weekly Value keeps independent pool resets and excludes a saturated pool', async t => {
  const home = await tempDirectory(t, 'AgentDeck weekly pools ');
  const profile = json([join(home, 'antigravity')]);
  const scope = { kind: 'verified-account', provider: 'antigravity', profile, accountId: 'acct_one' };
  const history = new QuotaHistory(home, () => now);
  const service = new WeeklyValueService({ history, clock: () => now });
  const geminiReset = '2026-04-07T08:00:00.000Z';
  const record = (pool, observedAt, usedPercent, resetsAt) =>
    history.record(quota('antigravity', observedAt, usedPercent, { pool, resetsAt }), profile, scope.accountId);
  await record('gemini', '2026-04-01T13:00:00Z', 20, geminiReset);
  await record('gemini', '2026-04-02T13:00:00Z', 99.5, geminiReset);
  await record('claude-gpt', '2026-04-02T13:00:00Z', 75, reset);
  const snapshot = { provider: 'antigravity', antigravityPoolUsage: {
    gemini: { '2026-04-01T12': usage('gemini-2.5-flash', 1_000_000, 'freshInput') },
    'claude-gpt': { '2026-04-01T12': usage('claude-sonnet-4-5', 1_000_000) },
  } };
  await history.record(quota('antigravity', '2026-04-02T13:00:00Z', 30, { pool: 'gemini', resetsAt: geminiReset }), profile);
  const evidence = new AnalyticsQuotaEvidence(history, () => [join(home, 'antigravity')]);
  assert.deepEqual((await evidence.historyFor('antigravity', 'all')).map(sample => sample.usedPercent), [30]);
  assert.deepEqual((await evidence.historyFor('antigravity', 'acct_one')).map(sample => sample.usedPercent), [20, 99.5, 75]);
  assert.ok((await evidence.weeklyFor(snapshot, 'all')).periods.some(week => week.pool === 'gemini' && week.endsAt === geminiReset));
  assert.equal((await evidence.weeklyFor(snapshot, 'acct_one')).reason, 'unverified-account');
  const { periods } = await service.project({ snapshot, scope });
  const gemini = periods.find(period => period.pool === 'gemini');
  const claude = periods.find(period => period.pool === 'claude-gpt');
  assert.equal(gemini.endsAt, geminiReset);
  assert.equal(gemini.usedCost.usd, 0.3);
  assert.deepEqual(gemini.allowance, { status: 'overage-excluded' });
  assert.equal(claude.endsAt, reset);
  assert.deepEqual(claude.allowance, { status: 'estimated', totalUsd: 20, unusedUsd: 5, evidenceCount: 1 });
});

test('a UTC-day spill that straddles a reset is counted once and prevents extrapolation in both weeks', async t => {
  const home = await tempDirectory(t, 'AgentDeck weekly spill ');
  const scope = { kind: 'verified-account', provider: 'claude', profile: join(home, 'claude'), accountId: 'acct_one' };
  const history = new QuotaHistory(home, () => now);
  const service = new WeeklyValueService({ history, clock: () => now });
  const priorReset = '2026-03-30T09:00:00.000Z';
  await history.record(quota('claude', '2026-03-29T13:00:00Z', 50, { resetsAt: priorReset }), scope.profile, scope.accountId);
  await history.record(quota('claude', '2026-04-02T13:00:00Z', 50), scope.profile, scope.accountId);
  const snapshot = { provider: 'claude', buckets: {
    '2026-03-29T12': usage('claude-sonnet-4-5', 1_000_000),
    '2026-03-30': usage('claude-sonnet-4-5', 1_000_000),
  } };
  const { periods } = await service.project({ snapshot, scope });
  assert.deepEqual(periods.map(period => [period.endsAt, period.usedCost.usd, period.boundaryApproximate, period.allowance.status]),
    [[priorReset, 15, true, 'usage-only'], [reset, 15, true, 'usage-only']]);
});
