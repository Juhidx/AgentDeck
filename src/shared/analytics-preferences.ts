import type { AnalyticsPreferences, AnalyticsPreferencesPatch } from './analytics';
import { parsePricingOverrides } from './analytics-pricing';
import { object } from './validation';

export const analyticsCurrencies = ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'CHF', 'CNY', 'INR'] as const;

export function defaultAnalyticsPreferences(): AnalyticsPreferences {
  return {
    schemaVersion: 1, timeZone: 'local', displayCurrency: 'USD', costDecimals: 2,
    compactNumbers: true, claudePricingBackend: 'anthropic', projectGrouping: 'repo',
    enableContentAnalysis: false, calibrateContentFigures: false, showEfficiency: true,
    showInsights: true, showUsageDiagnostics: false, showCostliestTurns: false,
    showWeeklyEquivalentValue: true, enableAchievements: true, autoRefreshExplorer: true,
    customModelPricingJson: '', advice: {
      enabled: false, provider: 'anthropic', model: '', maxTokens: 1024,
    },
  };
}

export function analyticsTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 128) return;
  if (value === 'local') return value;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

type AdvicePreferences = AnalyticsPreferences['advice'];
type ExplorerPreferences = Omit<AnalyticsPreferences, 'advice' | 'schemaVersion'>;
type Readers<T> = { [K in keyof T]-?: (value: unknown) => T[K] | undefined };

function oneOf<T extends string | number>(...choices: T[]): (value: unknown) => T | undefined {
  return value => choices.find(choice => choice === value);
}

function boolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
}

function boundedString(maxLength: number): (value: unknown) => string | undefined {
  return value => typeof value === 'string' && value.length <= maxLength ? value : undefined;
}

function adviceEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return;
  if (value === '') return '';
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch {
    return undefined;
  }
}

const preferenceReaders: Readers<ExplorerPreferences> = {
  timeZone: analyticsTimeZone,
  displayCurrency: oneOf(...analyticsCurrencies),
  costDecimals: oneOf(2, 3, 4),
  compactNumbers: boolean,
  claudePricingBackend: oneOf('anthropic', 'bedrock'),
  projectGrouping: oneOf('repo', 'folder', 'flat'),
  enableContentAnalysis: boolean,
  calibrateContentFigures: boolean,
  showEfficiency: boolean,
  showInsights: boolean,
  showUsageDiagnostics: boolean,
  showCostliestTurns: boolean,
  showWeeklyEquivalentValue: boolean,
  enableAchievements: boolean,
  autoRefreshExplorer: boolean,
  customModelPricingJson: value => typeof value === 'string' ? value : undefined,
};

const adviceReaders: Readers<AdvicePreferences> = {
  enabled: boolean,
  provider: oneOf('anthropic', 'openai-compatible'),
  model: boundedString(256),
  baseUrl: adviceEndpoint,
  maxTokens: value => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 8192
    ? value : undefined,
};

function readFields<T>(data: Record<string, unknown>, readers: Readers<T>): Partial<T> {
  const result: Partial<T> = {};
  for (const key of Object.keys(readers) as (keyof T & string)[]) {
    if (!Object.hasOwn(data, key)) continue;
    const value = readers[key](data[key]);
    if (value !== undefined) result[key] = value;
  }
  return result;
}

// Stored preferences can retain valid fields if another field is old or damaged.
export function readAnalyticsPreferencesPatch(data: Record<string, unknown>): AnalyticsPreferencesPatch {
  const patch = readFields(data, preferenceReaders);
  const advice = object(data.advice);
  return advice ? { ...patch, advice: readFields(advice, adviceReaders) } : patch;
}

export function parseAnalyticsPreferencesPatch(input: unknown): AnalyticsPreferencesPatch | undefined {
  const data = object(input);
  if (!data || !Object.keys(data).length) return;
  const patch = readAnalyticsPreferencesPatch(data);
  if (Object.keys(patch).length !== Object.keys(data).length) return;
  if (patch.advice && (!Object.keys(patch.advice).length ||
      Object.keys(patch.advice).length !== Object.keys(object(data.advice) ?? {}).length)) return;
  if (patch.customModelPricingJson !== undefined && 'error' in parsePricingOverrides(patch.customModelPricingJson)) return;
  return patch;
}
