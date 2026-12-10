import { object } from './validation';

// USD per million tokens, at public standard API rates.
export interface TokenPrice {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite5m?: number;
  readonly cacheWrite1h?: number;
}

export function modelId(value: string): boolean {
  return /^[a-z\d][a-z\d._:/@-]{0,199}$/i.test(value) &&
    value.split('/').every(part => !['__proto__', 'constructor', 'prototype'].includes(part));
}

function rate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1_000_000;
}

export function tokenPrice(value: unknown): TokenPrice | undefined {
  const entry = object(value);
  if (!entry || !rate(entry.input) || !rate(entry.output)) return;
  const price = { input: entry.input, output: entry.output };
  for (const key of ['cacheRead', 'cacheWrite5m', 'cacheWrite1h'] as const) {
    if (!Object.hasOwn(entry, key)) continue;
    const value = entry[key];
    if (!rate(value)) return;
    Object.assign(price, { [key]: value });
  }
  return price;
}

export const analyticsPricingOverrideLimit = 16 * 1024;
type OverridePrice = TokenPrice | 'ignore';
interface PricingOverrideRule {
  key: string;
  prefix: boolean;
  price: OverridePrice;
}

type ParsedPricingOverrides = { rules: PricingOverrideRule[] } | { error: string };

export function parsePricingOverrides(json: string): ParsedPricingOverrides {
  if (json.length > analyticsPricingOverrideLimit ||
      new TextEncoder().encode(json).length > analyticsPricingOverrideLimit) {
    return { error: 'Model pricing overrides exceed 16 KiB.' };
  }
  if (!json.trim()) return { rules: [] };
  let data: Record<string, unknown> | undefined;
  try {
    data = object(JSON.parse(json));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (!data || Object.keys(data).length > 64) return { error: 'Expected up to 64 model pricing rules in a JSON object.' };
  const rules: PricingOverrideRule[] = [];
  for (const [pattern, value] of Object.entries(data)) {
    const prefix = pattern.endsWith('*');
    const key = prefix ? pattern.slice(0, -1) : pattern;
    const price = value === 'ignore' ? value : value === 0
      ? { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } : tokenPrice(value);
    if (!modelId(key) || price === undefined) return { error: 'A model pricing override is invalid.' };
    rules.push({ key, prefix, price });
  }
  return { rules };
}
