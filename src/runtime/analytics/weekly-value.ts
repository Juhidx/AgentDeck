import type {
  ApiEquivalentCost, IndexedAnalyticsProvider, ProviderAnalyticsSnapshot, UtcBucketAggregate,
  WeeklyEquivalentPeriod, WeeklyEquivalentValue,
} from '../../shared/analytics';
import type { AntigravityQuotaPool } from '../../shared/providers';
import { sameQuotaReset, type QuotaSample } from '../../shared/quotas';
import { json } from '../files';
import { antigravityHomes, claudeHome, codexHome } from '../paths';
import { QuotaHistory } from '../quota-history';
import { defaultQuotaAccount, isQuotaAccountId } from '../quota-scope';
import { PricingCatalog, priceUsageTokens } from './pricing';
import { utcBucketRange, utcDayMs } from '../../shared/analytics-utc-buckets';

const weekMs = 7 * utcDayMs;
const weekMinutes = weekMs / 60_000;
const mondayUtc = Date.UTC(1970, 0, 5);
const antigravitySaturation = 99.5;

type UsageBuckets = Readonly<Record<string, UtcBucketAggregate>>;
type CostTotals = Omit<ApiEquivalentCost, 'pricingCoverage'>;
export type WeeklyUsageScope = { kind: 'home' } | {
  kind: 'verified-account'; provider: IndexedAnalyticsProvider; profile: string; accountId: string;
};

interface UsageSeries {
  pool?: AntigravityQuotaPool;
  buckets: UsageBuckets | undefined;
}

interface WeeklyProvider {
  profile(): string;
  series(snapshot: ProviderAnalyticsSnapshot): UsageSeries[];
}

const weeklyProviders = {
  claude: { profile: claudeHome, series: homeSeries },
  codex: { profile: codexHome, series: homeSeries },
  antigravity: {
    profile: () => json(antigravityHomes()),
    series: snapshot => [
      { pool: 'gemini', buckets: snapshot.antigravityPoolUsage?.gemini },
      { pool: 'claude-gpt', buckets: snapshot.antigravityPoolUsage?.['claude-gpt'] },
    ],
  },
} satisfies Record<IndexedAnalyticsProvider, WeeklyProvider>;

export interface WeeklyValueOptions {
  history?: Pick<QuotaHistory, 'read'>;
  pricing?: Pick<PricingCatalog, 'resolve'> & Partial<Pick<PricingCatalog, 'load'>>;
  clock?: () => number;
  profile?: (provider: IndexedAnalyticsProvider) => string;
}

interface PricedBucket extends CostTotals {
  start: number;
  end: number;
}

interface PeriodEvidence {
  buckets: PricedBucket[];
  samples: QuotaSample[];
}

export class WeeklyValueService {
  private readonly history: Pick<QuotaHistory, 'read'>;
  private readonly pricing: Pick<PricingCatalog, 'resolve'> & Partial<Pick<PricingCatalog, 'load'>>;
  private readonly clock: () => number;
  private readonly profile: (provider: IndexedAnalyticsProvider) => string;

  constructor(options: WeeklyValueOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.history = options.history ?? new QuotaHistory(undefined, this.clock);
    this.pricing = options.pricing ?? new PricingCatalog();
    this.profile = options.profile ?? (provider => weeklyProviders[provider].profile());
  }

  async project(source: { snapshot: ProviderAnalyticsSnapshot; scope: WeeklyUsageScope },
    accountId?: string): Promise<WeeklyEquivalentValue> {
    const { snapshot, scope } = source;
    const { provider } = snapshot;
    if (!supportsWeeklyValue(provider)) return { provider, status: 'unavailable', reason: 'unsupported-provider' };
    if (!matchesSourceAccount(provider, scope, accountId)) {
      return { provider, status: 'unavailable', reason: 'unverified-account' };
    }

    const adapter = weeklyProviders[provider];
    const verified = scope.kind === 'verified-account';
    const now = this.clock();
    await this.pricing.load?.().catch(() => undefined);
    const samples = await this.history.read(provider, verified ? scope.profile : this.profile(provider),
      verified ? scope.accountId : defaultQuotaAccount);
    const weeklySamples = samples.filter(sample => sample.durationMinutes === weekMinutes && sample.observedAt <= now)
      .sort((left, right) => left.observedAt - right.observedAt);
    const periods = adapter.series(snapshot).flatMap(series =>
      this.projectSeries(series, weeklySamples.filter(sample => sample.pool === series.pool), verified, now));
    periods.sort((left, right) => left.startsAt.localeCompare(right.startsAt));
    return { provider, status: 'available', scope: scope.kind, periods };
  }

  private projectSeries(series: UsageSeries, samples: QuotaSample[], verified: boolean, now: number): WeeklyEquivalentPeriod[] {
    const anchor = samples.at(-1)?.resetsAt ?? mondayUtc;
    const evidence = new Map<number, PeriodEvidence>();
    const approximate = new Set<number>();
    const periodAt = (time: number) => anchor + Math.floor((time - anchor) / weekMs) * weekMs;
    const periodEvidence = (start: number) => {
      const period = evidence.get(start) ?? { buckets: [], samples: [] };
      evidence.set(start, period);
      return period;
    };

    for (const [key, usage] of Object.entries(series.buckets ?? {})) {
      const range = utcBucketRange(key);
      if (!range || range.start > now || usage.totalTokens === 0) continue;
      const firstPeriod = periodAt(range.start);
      const lastPeriod = periodAt(range.end - 1);
      if (firstPeriod !== lastPeriod) {
        approximate.add(firstPeriod);
        approximate.add(lastPeriod);
      }
      const midpoint = range.start + (range.end - range.start) / 2;
      periodEvidence(periodAt(Math.min(midpoint, now))).buckets.push(this.priceBucket(usage, range));
    }
    if (verified) {
      for (const sample of samples) {
        const start = periodAt(sample.observedAt);
        if (sameQuotaReset(sample.resetsAt, start + weekMs)) periodEvidence(start).samples.push(sample);
      }
    }
    return Array.from(evidence, ([start, period]) => {
      const total = period.buckets.reduce(addCosts, emptyCost());
      const boundaryApproximate = approximate.has(start);
      return {
        startsAt: new Date(start).toISOString(),
        endsAt: new Date(start + weekMs).toISOString(),
        alignment: samples.length ? 'quota-reset' : 'monday-utc',
        ...(series.pool && { pool: series.pool }),
        usedCost: { ...total, pricingCoverage: total.totalTokens ? total.pricedTokens / total.totalTokens : 0 },
        boundaryApproximate,
        allowance: estimateAllowance(period, total.usd, boundaryApproximate, series.pool),
      };
    });
  }

  private priceBucket(bucket: UtcBucketAggregate, range: { start: number; end: number }): PricedBucket {
    let usd = 0;
    let pricedTokens = 0;
    for (const [model, usage] of Object.entries(bucket.byModel)) {
      if (!usage.pricingTokens) continue;
      const resolution = this.pricing.resolve(model, { mode: 'exact' });
      if (resolution.source !== 'built-in' && resolution.source !== 'litellm') continue;
      const price = priceUsageTokens(usage.pricingTokens, resolution);
      usd += price.costUsd;
      pricedTokens += price.pricedTokens;
    }
    return { ...range, usd, pricedTokens, totalTokens: bucket.totalTokens };
  }
}

function homeSeries(snapshot: ProviderAnalyticsSnapshot): UsageSeries[] {
  return [{ buckets: snapshot.buckets }];
}

function supportsWeeklyValue(provider: ProviderAnalyticsSnapshot['provider']): provider is IndexedAnalyticsProvider {
  return Object.hasOwn(weeklyProviders, provider);
}

function matchesSourceAccount(provider: IndexedAnalyticsProvider, scope: WeeklyUsageScope, accountId?: string): boolean {
  if (scope.kind === 'home') return accountId === undefined;
  return scope.provider === provider && scope.profile.trim().length > 0 &&
    isQuotaAccountId(scope.accountId) && scope.accountId !== defaultQuotaAccount &&
    (accountId === undefined || accountId === scope.accountId);
}

function emptyCost(): CostTotals {
  return { usd: 0, pricedTokens: 0, totalTokens: 0 };
}

function addCosts(total: CostTotals, cost: CostTotals): CostTotals {
  total.usd += cost.usd;
  total.pricedTokens += cost.pricedTokens;
  total.totalTokens += cost.totalTokens;
  return total;
}

function estimateAllowance(period: PeriodEvidence, observedUsd: number, boundaryApproximate: boolean,
  pool?: AntigravityQuotaPool): WeeklyEquivalentPeriod['allowance'] {
  if (pool && period.samples.some(sample => sample.usedPercent >= antigravitySaturation)) {
    return { status: 'overage-excluded' };
  }
  if (boundaryApproximate || !period.samples.length) return { status: 'usage-only' };

  const buckets = period.buckets.sort((left, right) => left.end - right.end);
  const pendingStarts: number[] = [];
  let earliestStart = Infinity;
  for (let index = buckets.length - 1; index >= 0; index -= 1) {
    const bucket = buckets[index];
    if (!bucket) continue;
    earliestStart = Math.min(earliestStart, bucket.start);
    pendingStarts[index] = earliestStart;
  }
  const throughObservation = emptyCost();
  const estimates: { usd: number; weight: number }[] = [];
  let nextIndex = 0;
  let nextBucket = buckets[nextIndex];
  const samplesAt = new Map(period.samples.map(sample => [sample.observedAt, sample]));
  for (const sample of samplesAt.values()) {
    while (nextBucket && nextBucket.end <= sample.observedAt) {
      addCosts(throughObservation, nextBucket);
      nextBucket = buckets[++nextIndex];
    }
    // A daily spill can overlap a later-starting hourly bucket in the pending list.
    if ((pendingStarts[nextIndex] ?? Infinity) < sample.observedAt ||
        sample.usedPercent <= 0 || throughObservation.usd <= 0) continue;
    const usedFraction = sample.usedPercent / 100;
    const usd = throughObservation.usd / usedFraction;
    const coverage = throughObservation.pricedTokens / throughObservation.totalTokens;
    if (coverage > 0 && Number.isFinite(usd)) estimates.push({ usd, weight: usedFraction * coverage });
  }

  estimates.sort((left, right) => left.usd - right.usd);
  const midpoint = estimates.reduce((total, estimate) => total + estimate.weight, 0) / 2;
  let cumulativeWeight = 0;
  const median = estimates.find(estimate => {
    cumulativeWeight += estimate.weight;
    return cumulativeWeight >= midpoint;
  });
  if (!median || median.usd < observedUsd) return { status: 'usage-only' };
  return { status: 'estimated', totalUsd: median.usd, unusedUsd: median.usd - observedUsd, evidenceCount: estimates.length };
}
