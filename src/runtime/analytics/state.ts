import { createHmac, randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AnalyticsPreferences, AnalyticsPreferencesPatch } from '../../shared/analytics';
import { object } from '../../shared/validation';
import { errorCode, json, quarantineCorruptFile, readBoundedFile, RuntimeError, writeAtomically } from '../files';
import { withFileLock } from '../locks';
import { agentDeckHome } from '../paths';
import { PricingOverrides } from './pricing-rates';

const preferenceLimit = 128 * 1024;
export const analyticsCurrencies = ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'CHF', 'CNY', 'INR'] as const;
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

export function analyticsTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 128) return;
  if (value === 'local') return value;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function normalizePreferences(data: Record<string, unknown>, defaults = defaultAnalyticsPreferences()): AnalyticsPreferences {
  const result = { ...defaults, advice: { ...defaults.advice } };
  for (const key of booleanPreferences) {
    const value = data[key];
    if (typeof value === 'boolean') result[key] = value;
  }
  result.timeZone = analyticsTimeZone(data.timeZone) ?? result.timeZone;
  result.displayCurrency = oneOf(data.displayCurrency, analyticsCurrencies, result.displayCurrency);
  result.costDecimals = oneOf(data.costDecimals, [2, 3, 4], result.costDecimals);
  result.claudePricingBackend = oneOf(data.claudePricingBackend, ['anthropic', 'bedrock'], result.claudePricingBackend);
  result.projectGrouping = oneOf(data.projectGrouping, ['repo', 'folder', 'flat'], result.projectGrouping);
  if (typeof data.customModelPricingJson === 'string') result.customModelPricingJson = data.customModelPricingJson;
  const advice = object(data.advice);
  if (advice) {
    if (typeof advice.enabled === 'boolean') result.advice.enabled = advice.enabled;
    result.advice.provider = oneOf(advice.provider, ['anthropic', 'openai-compatible'], result.advice.provider);
    if (typeof advice.model === 'string' && advice.model.length <= 256) result.advice.model = advice.model;
    if (typeof advice.maxTokens === 'number' && Number.isInteger(advice.maxTokens) &&
        advice.maxTokens >= 1 && advice.maxTokens <= 8192) result.advice.maxTokens = advice.maxTokens;
    if (Object.hasOwn(advice, 'baseUrl') && advice.baseUrl === undefined) delete result.advice.baseUrl;
    if (typeof advice.baseUrl === 'string' && advice.baseUrl.length <= 2048) {
      try {
        const url = new URL(advice.baseUrl);
        if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) {
          result.advice.baseUrl = url.href;
        }
      } catch {
        // Keep the stored endpoint if a patch supplies a malformed URL.
      }
    }
  }
  return result;
}

export class AnalyticsStateStore {
  private salt: Promise<Buffer> | undefined;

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
      const next = normalizePreferences(patch, current);
      if (typeof patch.customModelPricingJson === 'string') new PricingOverrides(next.customModelPricingJson);
      const content = json(next);
      if (Buffer.byteLength(content) > preferenceLimit) throw new RuntimeError('Analytics preferences exceed the supported size.');
      await writeAtomically(path, content);
      return next;
    });
  }

  async handle(kind: 'home' | 'file' | 'project' | 'session', identity: string): Promise<string> {
    const salt = await (this.salt ??= this.loadSalt().catch(error => {
      this.salt = undefined;
      throw error;
    }));
    return createHmac('sha256', salt).update(kind).update('\0').update(identity).digest('hex');
  }

  private loadSalt(): Promise<Buffer> {
    return this.lock(async () => {
      const path = join(this.directory, 'salt.key');
      const existing = await this.read(path, 64);
      if (existing) {
        const hex = existing.toString('utf8');
        if (!/^[a-f0-9]{64}$/.test(hex)) throw new RuntimeError('The analytics salt is invalid.');
        return Buffer.from(hex, 'hex');
      }
      const salt = randomBytes(32);
      await writeAtomically(path, Buffer.from(salt.toString('hex')), { createOnly: true, mode: 0o600 });
      return salt;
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
