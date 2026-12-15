import { join } from 'node:path';
import type { ProviderAnalyticsSnapshot } from '../../shared/analytics';
import { evaluateMilestones, renderMilestoneBadgeSvg, type LocalMilestoneBadge, type MilestoneAwardRecord } from '../../shared/analytics-milestones';
import { isProvider } from '../../shared/providers';
import { object } from '../../shared/validation';
import { json } from '../files';
import { analyticsDirectory } from './index-store';
import { LockedJsonStore } from './locked-json-store';

const maxMilestonesBytes = 32 * 1024;
const maxAwards = 200;

export class MilestoneEvaluator {
  private readonly store: LockedJsonStore<MilestoneAwardRecord[]>;

  constructor(directory = analyticsDirectory(), private readonly clock: () => number = Date.now) {
    this.store = new LockedJsonStore({
      filePath: join(directory, 'milestones.json'),
      lockPath: join(directory, '.state.lock'),
      maxBytes: maxMilestonesBytes,
      parse: parseMilestoneDocument,
      empty: () => [],
      clock,
    });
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

  loadAwards(): Promise<MilestoneAwardRecord[]> {
    return this.store.read();
  }

  clear(): Promise<boolean> {
    return this.store.clear();
  }

  private async recordAwards(additions: readonly MilestoneAwardRecord[]): Promise<void> {
    await this.store.update(current => {
      const map = new Map(current.map(award => [award.id, award]));
      for (const award of additions) {
        if (!map.has(award.id)) map.set(award.id, award);
      }
      const bounded = [...map.values()].slice(0, maxAwards);
      const serialized = json({ schemaVersion: 1, awards: bounded });
      if (Buffer.byteLength(serialized, 'utf8') > maxMilestonesBytes) return { result: undefined };
      return { content: serialized, result: undefined };
    });
  }
}

function parseMilestoneDocument(raw: unknown): MilestoneAwardRecord[] | undefined {
  const parsed = object(raw);
  if (parsed?.schemaVersion === 1 && Array.isArray(parsed.awards)) {
    return parsed.awards.flatMap(parseAward).slice(0, maxAwards);
  }
  return undefined;
}

function parseAward(raw: unknown): MilestoneAwardRecord[] {
  const data = object(raw);
  if (!data || typeof data.id !== 'string' || !data.id || data.id.length > 96 ||
      !isProvider(data.provider) || typeof data.earnedAt !== 'string') return [];
  return [{ id: data.id, provider: data.provider, earnedAt: data.earnedAt }];
}
