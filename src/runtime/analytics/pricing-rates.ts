import { parsePricingOverrides, type TokenPrice } from '../../shared/analytics-pricing';
import { RuntimeError } from '../files';

export { modelId, tokenPrice, type TokenPrice } from '../../shared/analytics-pricing';

const claudeHaiku = { input: 1, output: 5, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 };
const claudeSonnet = { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 };
const claudeOpus = { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 };
const claudeSonnet55 = { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 };
const claudeOpus55 = { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 };
const codexStandard = { input: 1.75, output: 14, cacheRead: 0.175 };
const gpt6Astra = { input: 8, output: 40, cacheRead: 0.4 };
const gpt6Sol = { input: 2, output: 10, cacheRead: 0.1 };
const gpt6Luna = { input: 0.1, output: 0.5, cacheRead: 0.01 };
const gemini4Hydrogen = { input: 1.5, output: 7.5, cacheRead: 0.15 };
const gemini4Neon = { input: 3, output: 15, cacheRead: 0.3 };
const gemini4Carbon = { input: 4, output: 20, cacheRead: 0.4 };

export const builtInPrices: ReadonlyMap<string, TokenPrice> = new Map([
  // https://www.anthropic.com/pricing
  ['claude-haiku-4-5', claudeHaiku],
  ['claude-haiku-4-5-20251001', claudeHaiku],
  ['claude-sonnet-4-5', claudeSonnet],
  ['claude-sonnet-4-5-20250929', claudeSonnet],
  ['claude-sonnet-4-6', claudeSonnet],
  ['claude-opus-4-6', claudeOpus],
  ['claude-sonnet-5-5', claudeSonnet55],
  ['claude-opus-5-5', claudeOpus55],
  // https://platform.openai.com/pricing/
  ['gpt-5.3-codex', codexStandard],
  ['gpt-5.6-luna', gpt6Luna],
  ['gpt-5.6-sol', gpt6Sol],
  ['gpt-6-luna', gpt6Luna],
  ['gpt-6-sol', gpt6Sol],
  ['gpt-6-astra', { input: 10, output: 50, cacheRead: 1 }],
  ['gpt-6.1-sol', gpt6Sol],
  ['gpt-6.2-sol', gpt6Sol],
  ['gpt-6.2-astra', gpt6Astra],
  ['gpt-6.3-astra', gpt6Astra],
  ['codex-auto-review', gpt6Sol],
  // https://ai.google.dev/gemini-api/docs/pricing
  ['gemini-2.5-flash', { input: 0.3, output: 2.5, cacheRead: 0.03 }],
  ['gemini-2.5-pro', { input: 1.25, output: 10, cacheRead: 0.125 }],
  ['gemini-3.1-pro', { input: 2, output: 12, cacheRead: 0.2 }],
  ['gemini-3.8-flash', { input: 0.75, output: 3.75, cacheRead: 0.075 }],
  ['gemini-4-hydrogen', gemini4Hydrogen],
  ['gemini-4-neon', gemini4Neon],
  ['gemini-4-carbon', gemini4Carbon],
  ['gemini-4-argon', gemini4Carbon],
  ['gemini-pro-orchestrator-neon', gemini4Neon],
  ['gemini-pro-orchestrator-carbon', gemini4Carbon],
]);

export function stripPricingProviderPrefix(model: string): string {
  return model.replace(/^(?:google|anthropic|openai|vertex_ai)\//, '');
}

export function builtInPrice(model: string): TokenPrice | undefined {
  return builtInPrices.get(model) ?? builtInPrices.get(stripPricingProviderPrefix(model));
}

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

export { formatAnalyticsCost } from '../../shared/analytics-currency';
