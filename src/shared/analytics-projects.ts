import { utcDayMs } from './analytics-utc-buckets.js';
import type { AnalyticsCalendarDay, ProjectUsageAggregate } from './analytics.js';

export type ProjectMatrixScale = 'day' | 'week' | 'month';

export interface ProjectUsageTotals {
  tokens: number;
  turns: number;
  costUsd: number;
  pricedTokens: number;
}

export interface ProjectMatrixRow {
  handle: string;
  label: string;
  usage: ProjectUsageTotals;
  cells: (ProjectUsageTotals | undefined)[];
}

export interface ProjectMatrixData {
  periods: readonly string[];
  rows: readonly ProjectMatrixRow[];
  approximate: boolean;
}

export function emptyProjectTotals(): ProjectUsageTotals {
  return { tokens: 0, turns: 0, costUsd: 0, pricedTokens: 0 };
}

export function addProjectTotals(target: ProjectUsageTotals, source: Omit<ProjectUsageAggregate, 'label'>): void {
  target.tokens += source.tokens;
  target.turns += source.turns;
  target.costUsd += source.costUsd;
  target.pricedTokens += source.pricedTokens ?? 0;
}

export function projectActivityMatrix(days: readonly AnalyticsCalendarDay[], scale: ProjectMatrixScale): ProjectMatrixData {
  const keys = days.map(day => periodKey(day.day, scale));
  const periods = [...new Set(keys)];
  const columns = new Map(periods.map((key, index) => [key, index]));
  const rows = new Map<string, ProjectMatrixRow>();
  for (const [index, day] of days.entries()) {
    const column = columns.get(keys[index] ?? '');
    if (column === undefined) continue;
    for (const [handle, usage] of Object.entries(day.usage.byProjectHandle ?? {})) {
      const row = rows.get(handle) ?? {
        handle, label: usage.label, usage: emptyProjectTotals(), cells: new Array<ProjectUsageTotals | undefined>(periods.length),
      };
      row.label = usage.label;
      addProjectTotals(row.usage, usage);
      addProjectTotals(row.cells[column] ??= emptyProjectTotals(), usage);
      rows.set(handle, row);
    }
  }
  return { periods, rows: [...rows.values()], approximate: days.some(day => day.approximate) };
}

function periodKey(day: string, scale: ProjectMatrixScale): string {
  if (scale === 'day') return day;
  if (scale === 'month') return day.slice(0, 7);
  const date = new Date(`${day}T00:00:00.000Z`);
  const mondayOffset = (date.getUTCDay() + 6) % 7;
  return new Date(date.getTime() - mondayOffset * utcDayMs).toISOString().slice(0, 10);
}
