import { join } from 'node:path';
import type { AnalyticsPreferences, IndexedAnalyticsProvider, ProviderAnalyticsSnapshot, UtcBucketAggregate } from '../../shared/analytics';
import { agentDeckHome } from '../paths';
import { LiteLlmPricingCache, type PricingCache } from './pricing-cache';
import { builtInPrice, estimatedClaudePrice, PricingOverrides, stripPricingProviderPrefix, type TokenPrice } from './pricing-rates';

export type PricingPolicy =
  | { mode: 'exact' | 'strict' }
  | { mode: 'estimated'; backend: AnalyticsPreferences['claudePricingBackend'] }
  | { mode: 'heatmap-estimate'; provider: IndexedAnalyticsProvider };

export type PricingResolution =
  | { source: 'built-in' | 'litellm' | 'override' | 'family'; price: TokenPrice }
  | { source: 'unpriced' | 'ignored' };

export type PricingTokens = NonNullable<UtcBucketAggregate['byModel'][string]['pricingTokens']>;

export function priceUsageTokens(tokens: PricingTokens, resolution: PricingResolution): { costUsd: number; pricedTokens: number } {
  if (!('price' in resolution)) return { costUsd: 0, pricedTokens: 0 };
  const { freshInput, cacheRead, output, cacheWrite5m = 0, cacheWrite1h = 0 } = tokens;
  const rates = resolution.price;
  return {
    costUsd: (freshInput * rates.input + cacheRead * (rates.cacheRead ?? 0) + output * rates.output +
      cacheWrite5m * (rates.cacheWrite5m ?? 0) + cacheWrite1h * (rates.cacheWrite1h ?? 0)) / 1_000_000,
    pricedTokens: freshInput + output + (rates.cacheRead === undefined ? 0 : cacheRead) +
      (rates.cacheWrite5m === undefined ? 0 : cacheWrite5m) + (rates.cacheWrite1h === undefined ? 0 : cacheWrite1h),
  };
}

// Price detached projection buckets. Checkpoints retain only the token quantities.
export function projectUsagePrices(buckets: Iterable<UtcBucketAggregate>, catalog: Pick<PricingCatalog, 'resolve'>,
  policy: PricingPolicy): NonNullable<ProviderAnalyticsSnapshot['apiEquivalentCost']> {
  let usd = 0;
  let pricedTokens = 0;
  let totalTokens = 0;
  for (const bucket of buckets) {
    bucket.costUsd = 0;
    bucket.pricedTokens = 0;
    for (const [model, usage] of Object.entries(bucket.byModel)) {
      usage.costUsd = 0;
      if (!usage.pricingTokens) continue;
      const { costUsd, pricedTokens } = priceUsageTokens(usage.pricingTokens, catalog.resolve(model, policy));
      usage.costUsd = costUsd;
      bucket.costUsd += costUsd;
      bucket.pricedTokens += pricedTokens;
    }
    usd += bucket.costUsd;
    pricedTokens += bucket.pricedTokens;
    totalTokens += bucket.totalTokens;
  }
  return { usd, pricedTokens, totalTokens, pricingCoverage: totalTokens === 0 ? 0 : pricedTokens / totalTokens };
}

function bedrockPrice(price: TokenPrice): TokenPrice {
  return {
    input: price.input * 1.1,
    output: price.output * 1.1,
    ...(price.cacheRead === undefined ? {} : { cacheRead: price.cacheRead * 1.1 }),
    ...(price.cacheWrite5m === undefined ? {} : { cacheWrite5m: price.cacheWrite5m * 1.1 }),
    ...(price.cacheWrite1h === undefined ? {} : { cacheWrite1h: price.cacheWrite1h * 1.1 }),
  };
}

function pricingPolicyKey(policy: PricingPolicy): string {
  if (policy.mode === 'estimated') return `estimated:${policy.backend}`;
  if (policy.mode === 'heatmap-estimate') return `heatmap-estimate:${policy.provider}`;
  return policy.mode;
}

export class PricingCatalog {
  private cache: PricingCache | undefined;
  private refresh: Promise<{ fetchedAt: string; entryCount: number }> | undefined;
  private readonly unresolvedClaudeModels = new Set<string>();
  private readonly resolvedCache = new Map<string, PricingResolution>();
  private lastOverridesJson: string | undefined;

  constructor(private overrides = new PricingOverrides(''),
    private readonly cacheStore = new LiteLlmPricingCache(join(agentDeckHome(), 'analytics'))) {}

  async load(): Promise<void> {
    const cache = await this.cacheStore.load();
    if (cache && (!this.cache || cache.fetchedAt > this.cache.fetchedAt)) {
      this.cache = cache;
      this.resolvedCache.clear();
    } else if (!cache && this.cache) {
      this.cache = undefined;
      this.resolvedCache.clear();
    }
  }

  updateOverrides(json: string): void {
    if (json === this.lastOverridesJson) return;
    this.overrides = new PricingOverrides(json);
    this.lastOverridesJson = json;
    this.unresolvedClaudeModels.clear();
    this.resolvedCache.clear();
  }

  refreshLiteLlm(): Promise<{ fetchedAt: string; entryCount: number }> {
    this.refresh ??= this.cacheStore.download().then(cache => {
      this.cache = cache;
      this.unresolvedClaudeModels.clear();
      this.resolvedCache.clear();
      return { fetchedAt: cache.fetchedAt, entryCount: cache.rates.size };
    }).finally(() => { this.refresh = undefined; });
    return this.refresh;
  }

  resolve(model: string, policy: PricingPolicy): PricingResolution {
    const cacheKey = `${pricingPolicyKey(policy)}\0${model}`;
    const memoized = this.resolvedCache.get(cacheKey);
    if (memoized) return memoized;
    const resolution = this.resolveUncached(model, policy);
    if (this.resolvedCache.size < 2048) this.resolvedCache.set(cacheKey, resolution);
    return resolution;
  }

  private resolveUncached(model: string, policy: PricingPolicy): PricingResolution {
    const exact = builtInPrice(model);
    const bare = stripPricingProviderPrefix(model);
    const cached = this.cache?.rates.get(model) ?? (bare !== model ? this.cache?.rates.get(bare) : undefined);
    if (policy.mode === 'exact' || (policy.mode === 'heatmap-estimate' && policy.provider === 'codex')) {
      if (exact) return { source: 'built-in', price: exact };
      if (cached) return { source: 'litellm', price: cached };
      return { source: 'unpriced' };
    }
    const override = this.overrides.resolve(model);
    if (override === 'ignore') return { source: 'ignored' };
    if (override) return { source: 'override', price: override };

    const family = policy.mode === 'estimated' ? estimatedClaudePrice(model) : undefined;
    const price = cached ?? exact ?? family;
    if (price) {
      const source = cached ? 'litellm' : exact ? 'built-in' : 'family';
      const bedrock = policy.mode === 'estimated' && policy.backend === 'bedrock' && /^(?:anthropic\/)?claude-/.test(model);
      return { source, price: bedrock ? bedrockPrice(price) : price };
    }
    if (policy.mode === 'estimated' && model.length <= 200 && this.unresolvedClaudeModels.size < 128) {
      this.unresolvedClaudeModels.add(model);
    }
    return { source: 'unpriced' };
  }

  get unresolvedClaudeModelCount(): number {
    return this.unresolvedClaudeModels.size;
  }
}
