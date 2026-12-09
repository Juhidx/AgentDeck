import { join } from 'node:path';
import type { AnalyticsPreferences, IndexedAnalyticsProvider } from '../../shared/analytics';
import { agentDeckHome } from '../paths';
import { LiteLlmPricingCache, type PricingCache } from './pricing-cache';
import { builtInPrices, estimatedClaudePrice, PricingOverrides, type TokenPrice } from './pricing-rates';

export type PricingPolicy =
  | { mode: 'exact' | 'strict' }
  | { mode: 'estimated'; backend: AnalyticsPreferences['claudePricingBackend'] }
  | { mode: 'heatmap-estimate'; provider: IndexedAnalyticsProvider };

export type PricingResolution =
  | { source: 'built-in' | 'litellm' | 'override' | 'family'; price: TokenPrice }
  | { source: 'unpriced' | 'ignored' };

function bedrockPrice(price: TokenPrice): TokenPrice {
  return {
    input: price.input * 1.1,
    output: price.output * 1.1,
    ...(price.cacheRead === undefined ? {} : { cacheRead: price.cacheRead * 1.1 }),
    ...(price.cacheWrite5m === undefined ? {} : { cacheWrite5m: price.cacheWrite5m * 1.1 }),
    ...(price.cacheWrite1h === undefined ? {} : { cacheWrite1h: price.cacheWrite1h * 1.1 }),
  };
}

export class PricingCatalog {
  private cache: PricingCache | undefined;
  private refresh: Promise<{ fetchedAt: string; entryCount: number }> | undefined;
  private readonly unresolvedClaudeModels = new Set<string>();

  constructor(private overrides = new PricingOverrides(''),
    private readonly cacheStore = new LiteLlmPricingCache(join(agentDeckHome(), 'analytics'))) {}

  async load(): Promise<void> {
    const cache = await this.cacheStore.load();
    if (!this.cache || (cache && cache.fetchedAt >= this.cache.fetchedAt)) this.cache = cache;
  }

  updateOverrides(json: string): void {
    this.overrides = new PricingOverrides(json);
    this.unresolvedClaudeModels.clear();
  }

  refreshLiteLlm(): Promise<{ fetchedAt: string; entryCount: number }> {
    this.refresh ??= this.cacheStore.download().then(cache => {
      this.cache = cache;
      this.unresolvedClaudeModels.clear();
      return { fetchedAt: cache.fetchedAt, entryCount: cache.rates.size };
    }).finally(() => { this.refresh = undefined; });
    return this.refresh;
  }

  resolve(model: string, policy: PricingPolicy): PricingResolution {
    const exact = builtInPrices.get(model);
    if (policy.mode === 'exact' || (policy.mode === 'heatmap-estimate' && policy.provider === 'codex')) {
      return exact ? { source: 'built-in', price: exact } : { source: 'unpriced' };
    }
    const override = this.overrides.resolve(model);
    if (override === 'ignore') return { source: 'ignored' };
    if (override) return { source: 'override', price: override };

    const family = policy.mode === 'estimated' ? estimatedClaudePrice(model) : undefined;
    if (policy.mode === 'estimated' && policy.backend === 'bedrock' && family) {
      return exact ? { source: 'built-in', price: bedrockPrice(exact) } : { source: 'family', price: bedrockPrice(family) };
    }
    const cached = this.cache?.rates.get(model);
    if (cached) return { source: 'litellm', price: cached };
    if (exact) return { source: 'built-in', price: exact };
    if (family) return { source: 'family', price: family };
    if (policy.mode === 'estimated' && model.length <= 200 && this.unresolvedClaudeModels.size < 128) {
      this.unresolvedClaudeModels.add(model);
    }
    return { source: 'unpriced' };
  }

  get unresolvedClaudeModelCount(): number {
    return this.unresolvedClaudeModels.size;
  }
}
