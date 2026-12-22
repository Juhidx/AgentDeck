import { evaluateMilestones, renderMilestoneBadgeSvg, type LocalMilestoneBadge } from '../../shared/analytics-milestones.js';
import type { AnalyticsTimeline } from '../../shared/analytics-timeline.js';
import type { AnalyticsPreferences, AnalyticsPreferencesPatch, ProviderAnalyticsSnapshot } from '../../shared/analytics.js';
import { keyed } from '../patch.js';
import { AnalyticsView } from './analytics-view.js';
import { analyticsCard, textNode, utf8ToBase64, type UsageFormat } from './usage-components.js';
import { AnalyticsViewStore } from './view-store.js';

export type MilestonesAction = { type: 'analytics:saveBadge'; badgeId: string } | { type: 'analytics:patchPreferences'; patch: AnalyticsPreferencesPatch };

const maxBadgeSvgCache = 64;

export class MilestonesView extends AnalyticsView {
  readonly label = 'Milestones';
  private readonly badgeSvgCache = new Map<string, string>();

  constructor(
    private readonly send: (action: MilestonesAction) => void,
    private readonly store = new AnalyticsViewStore(),
  ) { super(); }

  override supports(): boolean {
    return true;
  }

  render(_timeline: AnalyticsTimeline, _format: UsageFormat, _update: () => void,
    snapshot: ProviderAnalyticsSnapshot, preferences: AnalyticsPreferences): HTMLElement[] {
    if (!preferences.enableAchievements) {
      const card = keyed(analyticsCard('Local Milestones (Disabled)'), 'milestones-disabled');
      card.append(
        textNode('p', 'Local milestones are turned off. Enable them to compute programmatic vector SVG badges for streaks, token volume, cache efficiency, and model breadth.'),
        textNode('p', 'Zero network calls, zero raster PNGs, and zero coupling to the background indexer.'),
      );
      const enable = textNode('button', 'Enable Local Milestones');
      enable.type = 'button';
      enable.dataset.focusId = 'milestones-enable';
      enable.onclick = () => this.send({ type: 'analytics:patchPreferences', patch: { enableAchievements: true } });
      card.append(enable);
      return [card];
    }

    const badges = evaluateMilestones(snapshot, preferences.timeZone, Date.now(), this.store.milestoneEarnedDates);
    const earnedCount = badges.filter(badge => badge.earned).length;

    const container = keyed(document.createElement('div'), 'milestones-view');
    container.className = 'milestones-view';

    const header = keyed(analyticsCard('Local Milestones'), 'milestones-header');
    header.append(textNode('p', `Earned ${earnedCount} of ${badges.length} local milestones · Vector SVG badges · Zero network`));
    container.append(header);

    const grid = document.createElement('div');
    grid.className = 'milestones-grid';
    for (const badge of badges) {
      grid.append(this.badgeCard(badge, preferences.timeZone));
    }
    container.append(grid);
    return [container];
  }

  private badgeCard(badge: LocalMilestoneBadge, timeZone: string): HTMLElement {
    const card = keyed(document.createElement('article'), `milestone-${badge.id}`);
    card.className = `analytics-card milestone-card${badge.earned ? ' is-earned' : ''}`;

    const img = document.createElement('img');
    img.className = 'milestone-badge-svg';
    img.alt = `${badge.title} (${badge.earned ? 'Earned' : 'In progress'})`;
    img.src = this.badgeSvgUri(badge);

    const body = document.createElement('div');
    body.className = 'milestone-body';
    const progressText = `${badge.currentValue.toLocaleString()} / ${badge.targetValue.toLocaleString()} ${badge.unit}`;
    const status = textNode('span', badge.earned ? formatEarnedStatus(badge.earnedAt, timeZone) : progressText);
    status.className = 'milestone-status';

    const progress = document.createElement('div');
    progress.className = 'milestone-progress';
    const fill = document.createElement('div');
    fill.className = 'milestone-progress-fill';
    const pct = Math.min(100, Math.round((badge.currentValue / Math.max(1, badge.targetValue)) * 100));
    fill.style.width = `${pct}%`;
    progress.append(fill);

    body.append(textNode('h3', badge.title), textNode('p', badge.description), status, progress);
    const save = textNode('button', 'Save SVG…');
    save.type = 'button';
    save.dataset.focusId = 'save-' + badge.id;
    save.setAttribute('aria-label', 'Save ' + badge.title + ' SVG');
    save.onclick = () => this.send({ type: 'analytics:saveBadge', badgeId: badge.id });
    body.append(save);
    card.append(img, body);
    return card;
  }

  private badgeSvgUri(badge: LocalMilestoneBadge): string {
    const key = `${badge.id}|${badge.category}|${badge.title}|${badge.description}|` +
      `${badge.earned ? 1 : 0}|${Math.round(badge.progress * 100)}|${Math.round(144 * badge.progress)}`;
    const cached = this.badgeSvgCache.get(key);
    if (cached) return cached;
    const uri = `data:image/svg+xml;base64,${utf8ToBase64(renderMilestoneBadgeSvg(badge))}`;
    if (this.badgeSvgCache.size >= maxBadgeSvgCache) {
      const oldest = this.badgeSvgCache.keys().next().value;
      if (oldest !== undefined) this.badgeSvgCache.delete(oldest);
    }
    this.badgeSvgCache.set(key, uri);
    return uri;
  }
}

function formatEarnedStatus(earnedAt: string | undefined, timeZone: string): string {
  if (!earnedAt) return 'Earned';
  const parsed = Date.parse(earnedAt);
  if (!Number.isFinite(parsed)) return 'Earned';
  try {
    const formatted = new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      ...(timeZone !== 'local' && { timeZone }),
    }).format(parsed);
    return `Earned · ${formatted}`;
  } catch {
    return `Earned · ${earnedAt.slice(0, 10)}`;
  }
}
