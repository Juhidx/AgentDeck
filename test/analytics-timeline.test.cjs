const assert = require('node:assert/strict');
const { test } = require('node:test');
const { AnalyticsTimeline, UsageAnalyticsCoordinator, UsageAnalyticsRegistry } = require('../dist/runtime/analytics');

function usage(tokens, label) {
  const bucket = {
    turns: 1, sessions: 1, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0,
    totalTokens: tokens, pricedTokens: tokens, costUsd: tokens / 100, byModel: {},
  };
  if (label) bucket.byProjectHandle = { example: { label, tokens, turns: 1, costUsd: bucket.costUsd, pricedTokens: tokens } };
  return bucket;
}

test('calendar periods and drill-down reuse cached provider usage across timezones', async t => {
  let scans = 0;
  const buckets = {
    '2026-10-25T00': usage(2, 'Workspace'),
    '2026-10-24T21': usage(3, 'Workspace'),
    '2026-10-25T01': usage(5, 'Workspace'),
    '2026-09-10T12': usage(7),
  };
  const coordinator = new UsageAnalyticsCoordinator(new UsageAnalyticsRegistry([
    { provider: 'claude', async refresh() { scans++; return { provider: 'claude', buckets }; } },
    { provider: 'cursor', async refresh() { return { provider: 'cursor', activity: { sessions: 2 } }; } },
  ]));
  t.after(() => coordinator.dispose());
  await Promise.all([coordinator.refresh('claude'), coordinator.refresh('cursor')]);
  const now = Date.parse('2026-10-25T18:00:00Z');
  const helsinki = coordinator.timeline('claude', { timeZone: 'Europe/Helsinki', now });
  const today = helsinki.project('today');
  assert.equal(today.asOfDay, '2026-10-25');
  assert.equal(today.day.usage.totalTokens, 10);
  assert.equal(today.day.hours.length, 24);
  assert.equal(today.day.hours[0].usage.totalTokens, 3);
  assert.equal(today.day.hours[3].usage.totalTokens, 7);
  assert.equal(today.day.hours[4].usage.totalTokens, 0);
  assert.equal(today.day.approximate, false);
  assert.equal(today.day.usage.byProjectHandle.example.tokens, 10);
  assert.deepEqual(helsinki.days('today').map(day => day.day), ['2026-10-25']);
  assert.deepEqual(helsinki.days('all').map(day => day.day), ['2026-09-10', '2026-10-25']);
  assert.deepEqual(helsinki.days('7d'), helsinki.project('7d').days);
  assert.equal(helsinki.includes(Date.parse('2026-10-24T20:59:59Z'), 'today'), false);
  assert.equal(helsinki.includes(Date.parse('2026-10-24T21:00:00Z'), 'today'), true);
  assert.equal(helsinki.includes(Date.parse('2026-10-25T21:59:59Z'), 'today'), true);
  assert.equal(helsinki.includes(Date.parse('2026-10-25T22:00:00Z'), 'today'), false);
  assert.equal(helsinki.includes(NaN, 'all'), false);
  assert.equal(helsinki.recentDays(90)[89].usage.byProjectHandle.example.label, 'Workspace');
  assert.deepEqual(helsinki.project('7d').days.map(day => day.day),
    ['2026-10-19', '2026-10-20', '2026-10-21', '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25']);
  assert.equal(helsinki.project('30d').days.length, 30);
  assert.deepEqual(helsinki.project('all').months.map(month => [month.month, month.usage.totalTokens]),
    [['2026-09', 7], ['2026-10', 10]]);
  assert.equal(helsinki.month('2026-10')[24].usage.totalTokens, 10);
  assert.throws(() => helsinki.day('2026-02-31'), RangeError);
  assert.throws(() => helsinki.month('2026-99'), RangeError);

  const utc = coordinator.timeline('claude', { timeZone: 'UTC', now });
  assert.equal(utc.project('today').day.usage.totalTokens, 7);
  assert.equal(utc.day('2026-10-24').hourlyAvailable, true);
  assert.equal(utc.day('2026-10-24').hours[21].usage.totalTokens, 3);
  assert.equal(scans, 1);
  assert.equal(buckets['2026-10-25T00'].byProjectHandle.example.tokens, 2);
  assert.equal(coordinator.timeline('cursor', { timeZone: 'UTC', now }), undefined);
  const compare = coordinator.compare(['cursor', 'codex', 'claude', 'claude']);
  assert.deepEqual(Object.keys(compare), ['providers']);
  assert.deepEqual(compare.providers.map(snapshot => snapshot.provider), ['cursor', 'claude']);
  assert.equal(compare.providers[0].buckets, undefined);
});

test('calendar drill-down discloses UTC-day spill and fractional offsets without double counting', () => {
  const now = Date.parse('2026-04-04T10:00:00Z');
  const timeline = new AnalyticsTimeline({
    '2026-03-31': usage(100),
    '2026-04-02T18': usage(5),
    '2026-04-02T19': usage(7),
  }, { timeZone: 'Asia/Kathmandu', now });
  assert.equal(timeline.day('2026-03-31').usage.totalTokens, 100);
  assert.equal(timeline.day('2026-03-31').hourlyAvailable, false);
  assert.equal(timeline.day('2026-04-01').usage.totalTokens, 0);
  assert.equal(timeline.day('2026-04-01').hourlyAvailable, false);
  assert.equal(timeline.day('2026-04-01').hours, undefined);
  assert.equal(timeline.day('2026-04-02').approximate, true);
  assert.equal(timeline.day('2026-04-03').hours[0].usage.totalTokens, 5);
  assert.equal(timeline.day('2026-04-03').hours[1].usage.totalTokens, 7);
  assert.equal(timeline.project('all').months.reduce((sum, month) => sum + month.usage.totalTokens, 0), 112);

  const utc = new AnalyticsTimeline({ '2026-03-31': usage(100) }, { timeZone: 'UTC', now });
  assert.equal(utc.day('2026-03-31').approximate, false);
  assert.equal(utc.day('2026-03-31').hourlyAvailable, false);
  assert.equal(utc.day('2026-04-01').hourlyAvailable, true);

  const spring = new AnalyticsTimeline({
    '2026-03-29T00': usage(2),
    '2026-03-29T01': usage(5),
  }, { timeZone: 'Europe/Helsinki', now });
  assert.deepEqual(spring.day('2026-03-29').hours.slice(2, 5).map(hour => hour.usage.totalTokens), [2, 0, 5]);
  assert.equal(spring.day('2026-03-29').approximate, false);
});
