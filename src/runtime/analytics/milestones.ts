import { mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProviderAnalyticsSnapshot } from '../../shared/analytics';
import { evaluateMilestones, renderMilestoneBadgeSvg, type LocalMilestoneBadge, type MilestoneAwardRecord } from '../../shared/analytics-milestones';
import { isProvider } from '../../shared/providers';
import { object } from '../../shared/validation';
import { errorCode, json, localDirectory, readBoundedFile, unlinkWithRetry, writeAtomically } from '../files';
import { withFileLock } from '../locks';
import { analyticsDirectory, analyticsDirectoryExists } from './index-store';

const maxMilestonesBytes = 32 * 1024;
const maxAwards = 200;
const maxQuarantineFiles = 3;

export class MilestoneEvaluator {
  private readonly file: string;
  private readonly lock: string;

  constructor(private readonly directory = analyticsDirectory(), private readonly clock: () => number = Date.now) {
    this.file = join(directory, 'milestones.json');
    this.lock = join(directory, '.state.lock');
  }

  async evaluate(
    snapshot: ProviderAnalyticsSnapshot,
    options: { enabled: boolean; timeZone?: string } = { enabled: true },
  ): Promise<LocalMilestoneBadge[]> {
    if (!options.enabled) return [];
    const existing = await this.loadAwards();
    const earnedMap: Record<string, string> = {};
    for (const award of existing) earnedMap[award.id] = award.earnedAt;
    const now = this.clock();
    const badges = evaluateMilestones(snapshot, options.timeZone ?? 'local', now, earnedMap);
    const newlyEarned = badges.filter(badge => badge.earned && !earnedMap[badge.id]);
    if (newlyEarned.length > 0) {
      const nowIso = new Date(now).toISOString();
      await this.recordAwards(newlyEarned.map(badge => ({ id: badge.id, provider: badge.provider, earnedAt: nowIso })));
      for (const badge of newlyEarned) badge.earnedAt = nowIso;
    }
    return badges;
  }

  renderBadgeSvg(badge: LocalMilestoneBadge, theme: 'dark' | 'light' = 'dark'): string {
    return renderMilestoneBadgeSvg(badge, theme);
  }

  async loadAwards(): Promise<MilestoneAwardRecord[]> {
    if (!await analyticsDirectoryExists(this.directory)) return [];
    try {
      const { bytes } = await readBoundedFile(this.file, { maxBytes: maxMilestonesBytes });
      const parsed = object(JSON.parse(bytes.toString('utf8')) as unknown);
      if (parsed?.schemaVersion === 1 && Array.isArray(parsed.awards)) {
        return parsed.awards.flatMap(parseAward).slice(0, maxAwards);
      }
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return [];
    }
    await this.quarantine();
    return [];
  }

  async clear(): Promise<boolean> {
    if (!await analyticsDirectoryExists(this.directory)) return false;
    return withFileLock(this.lock, async () => {
      try {
        await unlinkWithRetry(this.file);
        return true;
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return false;
        throw error;
      }
    }, { waitMs: 2000 });
  }

  private async recordAwards(additions: readonly MilestoneAwardRecord[]): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await withFileLock(this.lock, async () => {
      const current = await this.loadAwards();
      const map = new Map(current.map(a => [a.id, a]));
      for (const award of additions) {
        if (!map.has(award.id)) map.set(award.id, award);
      }
      const bounded = [...map.values()].slice(0, maxAwards);
      const serialized = json({ schemaVersion: 1, awards: bounded });
      if (Buffer.byteLength(serialized, 'utf8') > maxMilestonesBytes) return;
      await writeAtomically(this.file, serialized);
    }, { waitMs: 2000 });
  }

  private async quarantine(): Promise<void> {
    try {
      await rename(this.file, `${this.file}.corrupt-${this.clock()}`);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return;
    }
    const entries = await localDirectory(this.directory).catch(() => []);
    const stale = entries
      .filter(entry => entry.isFile() && /^milestones\.json\.corrupt-\d{1,15}$/.test(entry.name))
      .map(entry => entry.name)
      .sort()
      .slice(0, -maxQuarantineFiles);
    for (const name of stale) {
      await unlinkWithRetry(join(this.directory, name)).catch(() => undefined);
    }
  }
}

function parseAward(raw: unknown): MilestoneAwardRecord[] {
  const data = object(raw);
  if (!data || typeof data.id !== 'string' || !data.id || data.id.length > 96 ||
      !isProvider(data.provider) || typeof data.earnedAt !== 'string') return [];
  return [{ id: data.id, provider: data.provider, earnedAt: data.earnedAt }];
}
