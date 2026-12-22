import type { AnalyticsTimelinePeriod, HookSessionActivity } from './analytics.js';
import type { AnalyticsTimeline } from './analytics-timeline.js';
import { computeLongestStreak } from './analytics-milestones.js';

export type ActivityScale = 'hour' | 'day' | 'month' | 'project' | 'session';

export interface ActivityGroup {
  label: string;
  sessions: number;
  turns: number;
  lastActiveAt: number;
  project?: string;
  parentKey?: string;
}

export const activityCoverage = 'Retained hooks only. Up to 1,000 recent sessions across providers, with limited history per session. Gaps can reflect missing events.';

export function activityTimeline(rows: readonly HookSessionActivity[], calendar: AnalyticsTimeline,
  period: AnalyticsTimelinePeriod, scale: ActivityScale) {
  const groups = new Map<string, ActivityGroup>();
  const activeDays = new Set<string>();
  let sessions = 0;
  let turns = 0;
  for (const row of rows) {
    const seen = new Set<string>();
    const counts = new Map<number, number>();
    for (const time of row.turnStarts) counts.set(time, (counts.get(time) ?? 0) + 1);
    for (const time of row.observations) {
      if (!calendar.includes(time, period)) continue;
      const { day, hour } = calendar.localTime(time);
      activeDays.add(day);
      const label = scale === 'session' ? row.key : scale === 'project' ? row.project :
        scale === 'month' ? day.slice(0, 7) : scale === 'hour' ? String(hour).padStart(2, '0') + ':00' : day;
      const group = groups.get(label) ?? { label, sessions: 0, turns: 0, lastActiveAt: time };
      if (scale === 'session') {
        group.project = row.project;
        if (row.parentKey) group.parentKey = row.parentKey;
      }
      if (!seen.has(label)) group.sessions++;
      seen.add(label);
      const prompts = counts.get(time) ?? 0;
      group.turns += prompts;
      turns += prompts;
      group.lastActiveAt = Math.max(group.lastActiveAt, time);
      groups.set(label, group);
    }
    if (seen.size) sessions++;
  }
  const ordered = [...groups.values()].sort((a, b) => scale === 'session' ? b.lastActiveAt - a.lastActiveAt :
    a.label.localeCompare(b.label));
  return { sessions, turns, activeDays: activeDays.size, longestStreak: computeLongestStreak([...activeDays].sort()), groups: ordered };
}
