import type { AnalyticsPreferences } from '../../shared/analytics';
import { parsePricingOverrides, type TokenPrice } from '../../shared/analytics-pricing';
import { RuntimeError } from '../files';

export { modelId, tokenPrice, type TokenPrice } from '../../shared/analytics-pricing';

const claudeHaiku = { input: 1, output: 5, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 };
const claudeSonnet = { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 };
const claudeOpus = { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 };
const codexStandard = { input: 1.75, output: 14, cacheRead: 0.175 };

export const builtInPrices: ReadonlyMap<string, TokenPrice> = new Map([
  // https://www.anthropic.com/pricing
  ['claude-haiku-4-5', claudeHaiku],
  ['claude-haiku-4-5-20251001', claudeHaiku],
  ['claude-sonnet-4-5', claudeSonnet],
  ['claude-sonnet-4-5-20250929', claudeSonnet],
  ['claude-sonnet-4-6', claudeSonnet],
  ['claude-opus-4-6', claudeOpus],
  // https://platform.openai.com/pricing/
  ['gpt-5.3-codex', codexStandard],
  ['gpt-6-astra', { input: 10, output: 50, cacheRead: 1 }],
  // https://ai.google.dev/gemini-api/docs/pricing
  ['gemini-2.5-flash', { input: 0.3, output: 2.5, cacheRead: 0.03 }],
]);

export function estimatedClaudePrice(model: string): TokenPrice | undefined {
  const match = /^(?:anthropic\/)?claude-(haiku|sonnet|opus)-/.exec(model);
  switch (match?.[1]) {
    case 'haiku': return claudeHaiku;
    case 'sonnet': return claudeSonnet;
    case 'opus': return claudeOpus;
    case undefined: return undefined;
  }
}

type OverridePrice = TokenPrice | 'ignore';

export class PricingOverrides {
  private readonly exact = new Map<string, OverridePrice>();
  private readonly prefixes: [string, OverridePrice][] = [];

  constructor(json: string) {
    const parsed = parsePricingOverrides(json);
    if ('error' in parsed) throw new RuntimeError(parsed.error);
    for (const { key, prefix, price } of parsed.rules) {
      if (prefix) this.prefixes.push([key, price]);
      else this.exact.set(key, price);
    }
    this.prefixes.sort(([left], [right]) => right.length - left.length);
  }

  resolve(model: string): OverridePrice | undefined {
    return this.exact.get(model) ?? this.prefixes.find(([prefix]) => model.startsWith(prefix))?.[1];
  }
}

// ECB euro reference rates, 2026-12-01. Converted figures are display estimates.
// https://www.ecb.europa.eu/stats/exchange/eurofxref/shared/pdf/2026/12/20261201.pdf
const euroRates: Record<AnalyticsPreferences['displayCurrency'], number> = {
  USD: 1.0907, EUR: 1, GBP: 0.83543, JPY: 174.37, CAD: 1.5550, AUD: 1.6403, CHF: 0.9193, CNY: 7.2691, INR: 100.8933,
};

export function formatAnalyticsCost(usd: number, currency: AnalyticsPreferences['displayCurrency'],
  decimals: AnalyticsPreferences['costDecimals'], locale?: string): string {
  const converted = usd * (euroRates[currency] / euroRates.USD);
  const amount = Number.isFinite(converted) && converted !== 0 ? converted : 0;
  const formatted = new Intl.NumberFormat(locale, {
    style: 'currency', currency, minimumFractionDigits: decimals, maximumFractionDigits: decimals,
  }).format(amount);
  return currency === 'USD' ? formatted : `≈${formatted}`;
}
