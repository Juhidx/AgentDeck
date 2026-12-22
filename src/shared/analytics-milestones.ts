import { bucketInputStats } from './analytics-buckets';
import { AnalyticsTimeline } from './analytics-timeline';
import type { ProviderAnalyticsSnapshot } from './analytics';
import type { Provider } from './providers';

export type MilestoneCategory = 'streak' | 'active-days' | 'volume' | 'cache' | 'breadth';

export interface LocalMilestoneBadge {
  id: string;
  provider: Provider;
  category: MilestoneCategory;
  title: string;
  description: string;
  earned: boolean;
  progress: number;       // 0..1
  currentValue: number;
  targetValue: number;
  unit: string;
  earnedAt?: string;
}

export interface MilestoneAwardRecord {
  id: string;
  provider: Provider;
  earnedAt: string;
}

export function evaluateMilestones(
  snapshot: ProviderAnalyticsSnapshot,
  timeZone = 'local',
  now = Date.now(),
  earnedDates: Readonly<Record<string, string>> = {},
): LocalMilestoneBadge[] {
  const badges: LocalMilestoneBadge[] = [];
  const provider = snapshot.provider;

  if (!snapshot.buckets || !snapshot.capabilities.tokens) {
    const sessions = snapshot.activity?.sessions ?? 0;
    if (provider === 'cursor' || provider === 'kimi') {
      badges.push(makeBadge({
        id: `${provider}:activity-sessions-10`,
        provider,
        category: 'active-days',
        title: '10 Active Sessions',
        description: 'Observed 10 local hook sessions.',
        currentValue: sessions,
        targetValue: 10,
        unit: 'sessions',
        earnedDates,
      }));
    }
    return badges;
  }

  const timeline = new AnalyticsTimeline(snapshot.buckets, { timeZone, now });
  const allDays = timeline.days('all');
  const activeDayList = allDays.filter(day => day.usage.totalTokens > 0 || day.usage.turns > 0);
  const activeDays = activeDayList.length;
  const longestStreak = computeLongestStreak(activeDayList.map(day => day.day));
  const peak7dTokens = computePeak7dTokens(allDays);
  const totalTokens = allDays.reduce((sum, day) => sum + day.usage.totalTokens, 0);
  let totalCacheRead = 0;
  let totalInput = 0;
  for (const day of allDays) {
    const stats = bucketInputStats(day.usage);
    totalCacheRead += stats.cacheRead;
    totalInput += stats.totalInput;
  }
  const cacheHitPercent = totalInput > 0 ? Math.round((totalCacheRead / totalInput) * 1000) / 10 : 0;
  const distinctModels = new Set<string>();
  for (const day of activeDayList) {
    for (const model of Object.keys(day.usage.byModel)) distinctModels.add(model);
  }

  const efforts = new Set<string>();
  let pricedUsd = 0;
  let pricedTokens = 0;
  for (const { usage } of activeDayList) {
    if (usage.pricedTokens > 0) {
      pricedUsd += usage.costUsd;
      pricedTokens += usage.pricedTokens;
    }
    for (const model of Object.values(usage.byModel)) {
      for (const [level, count] of Object.entries(model.efforts ?? {})) {
        if (count > 0 && level !== 'unknown') efforts.add(level);
      }
      if (model.effort && model.effort !== 'unknown') efforts.add(model.effort);
    }
  }
  const definitions: Omit<Parameters<typeof makeBadge>[0], 'provider' | 'earnedDates'>[] = [
    {
      id: `${provider}:streak-7`,
      category: 'streak',
      title: '7-Day Streak',
      description: 'Active on 7 consecutive local calendar days.',
      currentValue: longestStreak,
      targetValue: 7,
      unit: 'days',
    },
    {
      id: `${provider}:streak-30`,
      category: 'streak',
      title: '30-Day Streak',
      description: 'Active on 30 consecutive local calendar days.',
      currentValue: longestStreak,
      targetValue: 30,
      unit: 'days',
    },
    {
      id: `${provider}:active-days-30`,
      category: 'active-days',
      title: '30 Active Days',
      description: 'Indexed usage across 30 distinct calendar days.',
      currentValue: activeDays,
      targetValue: 30,
      unit: 'days',
    },
    {
      id: `${provider}:volume-10m`,
      category: 'volume',
      title: '10M Processed',
      description: 'Processed 10M+ total tokens across indexed history.',
      currentValue: totalTokens,
      targetValue: 10_000_000,
      unit: 'tokens',
    },
    {
      id: `${provider}:volume-100m`,
      category: 'volume',
      title: '100M Processed',
      description: 'Processed 100M+ total tokens across indexed history.',
      currentValue: totalTokens,
      targetValue: 100_000_000,
      unit: 'tokens',
    },
    {
      id: `${provider}:peak-7d-5m`,
      category: 'volume',
      title: '5M Rolling 7d Peak',
      description: 'Reached 5M+ tokens in a rolling 7-day window.',
      currentValue: peak7dTokens,
      targetValue: 5_000_000,
      unit: 'tokens',
    },
    {
      id: `${provider}:cache-master-85`,
      category: 'cache',
      title: '85%+ Cache Master',
      description: 'Sustained 85%+ cache hit rate across indexed input.',
      currentValue: cacheHitPercent,
      targetValue: 85,
      unit: '%',
    },
    {
      id: `${provider}:model-breadth-3`,
      category: 'breadth',
      title: 'Multi-Model Explorer',
      description: 'Used 3 or more distinct models in indexed sessions.',
      currentValue: distinctModels.size,
      targetValue: 3,
      unit: 'models',
    },
  ];

  if (efforts.size) definitions.push({
    id: provider + ':effort-breadth-3', category: 'breadth', title: 'Effort Explorer',
    description: 'Used 3 distinct reasoning efforts.', currentValue: efforts.size, targetValue: 3, unit: 'efforts',
  });
  if (snapshot.capabilities.costs) {
    for (const tier of [100, 1000]) definitions.push({
      id: provider + ':equivalent-' + tier, category: 'volume', title: '$' + tier + ' API Equivalent',
      description: pricedTokens < totalTokens ? 'Priced usage only • Partial coverage' : 'Estimated from priced usage.',
      currentValue: Math.floor(pricedUsd * 100) / 100, targetValue: tier, unit: 'USD estimate',
    });
  }
  for (const def of definitions) {
    badges.push(makeBadge({ ...def, provider, earnedDates }));
  }
  return badges;
}

function makeBadge(input: {
  id: string;
  provider: Provider;
  category: MilestoneCategory;
  title: string;
  description: string;
  currentValue: number;
  targetValue: number;
  unit: string;
  earnedDates: Readonly<Record<string, string>>;
}): LocalMilestoneBadge {
  const earned = input.currentValue >= input.targetValue;
  const progress = input.targetValue > 0 ? Math.min(1, Math.max(0, input.currentValue / input.targetValue)) : 0;
  const earnedAt = input.earnedDates[input.id];
  return {
    id: input.id,
    provider: input.provider,
    category: input.category,
    title: input.title,
    description: input.description,
    earned,
    progress,
    currentValue: input.currentValue,
    targetValue: input.targetValue,
    unit: input.unit,
    ...(earnedAt && { earnedAt }),
  };
}

export function computeLongestStreak(sortedDays: readonly string[]): number {
  if (!sortedDays.length) return 0;
  let longest = 1;
  let current = 1;
  for (let i = 1; i < sortedDays.length; i++) {
    const prev = Date.parse(`${sortedDays[i - 1]}T00:00:00Z`);
    const next = Date.parse(`${sortedDays[i]}T00:00:00Z`);
    if (next - prev === 86_400_000) {
      current++;
      if (current > longest) longest = current;
    } else if (next > prev) {
      current = 1;
    }
  }
  return longest;
}

export function computePeak7dTokens(days: readonly { day: string; usage: { totalTokens: number } }[]): number {
  let peak = 0;
  for (let i = 0; i < days.length; i++) {
    const endMs = Date.parse(`${days[i]!.day}T00:00:00Z`);
    let windowSum = 0;
    for (let j = i; j >= 0; j--) {
      const startMs = Date.parse(`${days[j]!.day}T00:00:00Z`);
      if (endMs - startMs > 6 * 86_400_000) break;
      windowSum += days[j]!.usage.totalTokens;
    }
    if (windowSum > peak) peak = windowSum;
  }
  return peak;
}

export function renderMilestoneBadgeSvg(badge: LocalMilestoneBadge, theme: 'dark' | 'light' = 'dark'): string {
  const bg = theme === 'dark' ? '#1e1e1e' : '#ffffff';
  const border = badge.earned ? (theme === 'dark' ? '#3fb950' : '#1a7f37') : (theme === 'dark' ? '#3a3d41' : '#d0d7de');
  const fg = theme === 'dark' ? '#e6edf3' : '#1f2328';
  const muted = theme === 'dark' ? '#8b949e' : '#656d76';
  const accent = badge.earned ? '#3fb950' : '#3794ff';
  const glyph = milestoneIconPath(badge.category);
  const pct = Math.round(badge.progress * 100);
  const status = badge.earned ? 'Earned' : `${pct}%`;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="280" height="96" viewBox="0 0 280 96" role="img" aria-label="${escapeXml(badge.title)}">`,
    `  <rect x="1" y="1" width="278" height="94" rx="10" fill="${bg}" stroke="${border}" stroke-width="1.5"/>`,
    `  <circle cx="38" cy="48" r="22" fill="${accent}" fill-opacity="0.16" stroke="${accent}" stroke-width="1.5"/>`,
    `  <path d="${glyph}" fill="none" stroke="${accent}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`,
    `  <text x="72" y="34" fill="${fg}" font-family="system-ui, -apple-system, sans-serif" font-size="14" font-weight="600">${escapeXml(badge.title)}</text>`,
    `  <text x="72" y="54" fill="${muted}" font-family="system-ui, -apple-system, sans-serif" font-size="11">${escapeXml(badge.description.slice(0, 42))}</text>`,
    `  <rect x="72" y="66" width="144" height="6" rx="3" fill="${border}" fill-opacity="0.4"/>`,
    `  <rect x="72" y="66" width="${Math.round(144 * badge.progress)}" height="6" rx="3" fill="${accent}"/>`,
    `  <text x="266" y="73" text-anchor="end" fill="${accent}" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="600">${escapeXml(status)}</text>`,
    '</svg>',
  ].join('\n');
}

function milestoneIconPath(category: MilestoneCategory): string {
  switch (category) {
    case 'streak': return 'M38 35 L43 45 L39 45 L42 58 L33 47 L37 47 Z';
    case 'active-days': return 'M30 40 H46 V56 H30 Z M34 36 V40 M42 36 V40 M30 45 H46';
    case 'volume': return 'M30 54 L36 46 L41 50 L47 38';
    case 'cache': return 'M31 48 L36 53 L46 41';
    case 'breadth': return 'M38 36 L47 42 L38 48 L29 42 Z M29 48 L38 54 L47 48';
  }
}

export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}
