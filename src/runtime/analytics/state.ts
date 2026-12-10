import { createHmac, randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AnalyticsPreferences, AnalyticsPreferencesPatch } from '../../shared/analytics';
import { readAnalyticsPreferencesPatch } from '../../shared/analytics-preferences';
import { object } from '../../shared/validation';
import { errorCode, json, quarantineCorruptFile, readBoundedFile, RuntimeError, writeAtomically } from '../files';
import { withFileLock } from '../locks';
import { agentDeckHome } from '../paths';
import { PricingOverrides } from './pricing-rates';

const preferenceLimit = 128 * 1024;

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

function normalizePreferences(data: Record<string, unknown>, defaults = defaultAnalyticsPreferences()): AnalyticsPreferences {
  const patch = readAnalyticsPreferencesPatch(data);
  const result = { ...defaults, ...patch, advice: { ...defaults.advice, ...patch.advice } };
  const advice = object(data.advice);
  if (advice && Object.hasOwn(advice, 'baseUrl') && advice.baseUrl === undefined) delete result.advice.baseUrl;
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
      if (typeof patch.customModelPricingJson === 'string') new PricingOverrides(patch.customModelPricingJson);
      const next = normalizePreferences(patch, current);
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
