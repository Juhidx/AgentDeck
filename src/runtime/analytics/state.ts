import { createHmac, randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AnalyticsPreferences } from '../../shared/analytics';
import { object } from '../../shared/validation';
import { errorCode, json, quarantineCorruptFile, readBoundedFile, RuntimeError, writeAtomically } from '../files';
import { withFileLock } from '../locks';
import { agentDeckHome } from '../paths';
import { PricingOverrides } from './pricing-rates';

const preferenceLimit = 128 * 1024;
const currencies = ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'CHF', 'CNY', 'INR'] as const;
const booleanPreferences = [
  'compactNumbers', 'enableContentAnalysis', 'calibrateContentFigures', 'showEfficiency',
  'showInsights', 'showUsageDiagnostics', 'showCostliestTurns', 'showWeeklyEquivalentValue',
  'enableAchievements', 'autoRefreshExplorer',
] as const;

export function defaultAnalyticsPreferences(): AnalyticsPreferences {
  return {
    schemaVersion: 1, timeZone: 'local', displayCurrency: 'USD', costDecimals: 2,
    compactNumbers: true, claudePricingBackend: 'anthropic', projectGrouping: 'repo',
    enableContentAnalysis: false, calibrateContentFigures: false, showEfficiency: true,
    showInsights: true, showUsageDiagnostics: true, showCostliestTurns: true,
    showWeeklyEquivalentValue: true, enableAchievements: true, autoRefreshExplorer: true,
    customModelPricingJson: '', advice: {
      enabled: false, provider: 'anthropic', model: '', maxTokens: 1024,
    },
  };
}

function oneOf<T extends string | number>(value: unknown, choices: readonly T[], fallback: T): T {
  return choices.find(choice => choice === value) ?? fallback;
}

function timeZone(value: unknown): string {
  if (typeof value !== 'string' || value.length > 128 || value === 'local') return 'local';
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return 'local';
  }
}

function normalizePreferences(data: Record<string, unknown>): AnalyticsPreferences {
  const result = defaultAnalyticsPreferences();
  for (const key of booleanPreferences) {
    const value = data[key];
    if (typeof value === 'boolean') result[key] = value;
  }
  result.timeZone = timeZone(data.timeZone);
  result.displayCurrency = oneOf(data.displayCurrency, currencies, result.displayCurrency);
  result.costDecimals = oneOf(data.costDecimals, [2, 3, 4], result.costDecimals);
  result.claudePricingBackend = oneOf(data.claudePricingBackend, ['anthropic', 'bedrock'], result.claudePricingBackend);
  result.projectGrouping = oneOf(data.projectGrouping, ['repo', 'folder', 'flat'], result.projectGrouping);
  if (typeof data.customModelPricingJson === 'string') result.customModelPricingJson = data.customModelPricingJson;
  const advice = object(data.advice);
  if (advice) {
    result.advice.enabled = advice.enabled === true;
    result.advice.provider = oneOf(advice.provider, ['anthropic', 'openai-compatible'], result.advice.provider);
    if (typeof advice.model === 'string' && advice.model.length <= 256) result.advice.model = advice.model;
    if (typeof advice.maxTokens === 'number' && Number.isInteger(advice.maxTokens) &&
        advice.maxTokens >= 1 && advice.maxTokens <= 8192) result.advice.maxTokens = advice.maxTokens;
    if (typeof advice.baseUrl === 'string' && advice.baseUrl.length <= 2048) {
      try {
        const url = new URL(advice.baseUrl);
        if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) {
          result.advice.baseUrl = url.href;
        }
      } catch {
        // Leave malformed endpoints unset.
      }
    }
  }
  return result;
}

export type AnalyticsPreferencesPatch = Partial<Omit<AnalyticsPreferences, 'advice' | 'schemaVersion'>> & {
  advice?: Partial<AnalyticsPreferences['advice']>;
};

export class AnalyticsStateStore {
  constructor(private readonly directory = join(agentDeckHome(), 'analytics')) {}

  async preferences(): Promise<AnalyticsPreferences> {
    // A cold read need not create an analytics directory.
    const path = join(this.directory, 'preferences.json');
    try {
      await lstat(path);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return defaultAnalyticsPreferences();
      throw error;
    }
    return this.lock(() => this.readPreferences(path));
  }

  updatePreferences(patch: AnalyticsPreferencesPatch): Promise<AnalyticsPreferences> {
    return this.lock(async () => {
      const path = join(this.directory, 'preferences.json');
      const current = await this.readPreferences(path);
      const next = normalizePreferences({ ...current, ...patch, advice: { ...current.advice, ...patch.advice } });
      if (patch.customModelPricingJson !== undefined) new PricingOverrides(next.customModelPricingJson);
      const content = json(next);
      if (Buffer.byteLength(content) > preferenceLimit) throw new RuntimeError('Analytics preferences exceed the supported size.');
      await writeAtomically(path, content);
      return next;
    });
  }

  handle(kind: 'home' | 'file' | 'project', identity: string): Promise<string> {
    return this.lock(async () => {
      const path = join(this.directory, 'salt.key');
      const existing = await this.read(path, 64);
      const salt = existing ?? Buffer.from(randomBytes(32).toString('hex'));
      if (!/^[a-f0-9]{64}$/.test(salt.toString())) throw new RuntimeError('The analytics salt is invalid.');
      if (!existing) await writeAtomically(path, salt, { createOnly: true, mode: 0o600 });
      return createHmac('sha256', Buffer.from(salt.toString(), 'hex')).update(kind).update('\0').update(identity).digest('hex');
    });
  }

  private async readPreferences(path: string): Promise<AnalyticsPreferences> {
    const bytes = await this.read(path, preferenceLimit);
    if (!bytes) return defaultAnalyticsPreferences();
    let data: Record<string, unknown> | undefined;
    try {
      data = object(JSON.parse(bytes.toString('utf8')));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (data?.schemaVersion === 1) return normalizePreferences(data);
    if (typeof data?.schemaVersion === 'number' && data.schemaVersion > 1) {
      throw new RuntimeError('Analytics preferences require a newer AgentDeck version.');
    }
    await quarantineCorruptFile(path, bytes);
    return defaultAnalyticsPreferences();
  }

  private async read(path: string, maxBytes: number): Promise<Buffer | undefined> {
    try {
      const directory = await lstat(this.directory);
      if (!directory.isDirectory()) throw new RuntimeError('Expected a local analytics directory.');
      return (await readBoundedFile(path, { maxBytes, whole: true })).bytes;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  }

  private async lock<T>(operation: () => Promise<T>): Promise<T> {
    try {
      if (!(await lstat(this.directory)).isDirectory()) throw new RuntimeError('Expected a local analytics directory.');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    return withFileLock(join(this.directory, '.state.lock'), operation, { waitMs: 2000 });
  }
}
