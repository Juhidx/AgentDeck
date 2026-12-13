import type { AnalyticsCalendarDay, AnalyticsCalendarMonth, AnalyticsDayDetail, AnalyticsTimelinePeriod,
  AnalyticsTimelineProjection, UtcBucketAggregate } from './analytics';
import { emptyUsageBucket, mergeUsageBucket } from './analytics-buckets';
import { utcBucketRange, utcDayMs as dayMs } from './analytics-utc-buckets';

const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const monthPattern = /^\d{4}-\d{2}$/;

interface LocalTime {
  day: string;
  hour: number;
}

interface IndexedDay extends AnalyticsCalendarDay {
  byHour: Map<number, UtcBucketAggregate>;
}

export interface AnalyticsTimelineOptions {
  timeZone?: string;
  now?: number;
}

export class AnalyticsTimeline {
  readonly timeZone: string;
  readonly asOfDay: string;
  private readonly indexedDays = new Map<string, IndexedDay>();
  private readonly calendar: Intl.DateTimeFormat;

  constructor(buckets: Readonly<Record<string, UtcBucketAggregate>>, { timeZone = 'local', now = Date.now() }: AnalyticsTimelineOptions = {}) {
    this.calendar = new Intl.DateTimeFormat('en', {
      timeZone: timeZone === 'local' ? undefined : timeZone,
      calendar: 'iso8601', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', hourCycle: 'h23',
    });
    this.timeZone = this.calendar.resolvedOptions().timeZone;
    this.asOfDay = this.localTime(now).day;
    for (const [key, usage] of Object.entries(buckets)) this.add(key, usage);
  }

  project(period: AnalyticsTimelinePeriod): AnalyticsTimelineProjection {
    const scope = { timeZone: this.timeZone, asOfDay: this.asOfDay };
    if (period === 'today') return { ...scope, period, day: this.day(this.asOfDay) };
    if (period === 'all') return { ...scope, period, months: this.months() };
    return { ...scope, period, days: this.recentDays(period === '7d' ? 7 : 30) };
  }

  recentDays(count: 7 | 30 | 90): readonly AnalyticsCalendarDay[] {
    const end = dayStart(this.asOfDay);
    return Array.from({ length: count }, (_, index) => this.daySummary(dateKey(end - (count - index - 1) * dayMs)));
  }

  days(period: AnalyticsTimelinePeriod): readonly AnalyticsCalendarDay[] {
    if (period === 'today') return [this.daySummary(this.asOfDay)];
    if (period === 'all') return [...this.indexedDays.keys()].sort().map(day => this.daySummary(day));
    return this.recentDays(period === '7d' ? 7 : 30);
  }

  includes(timestamp: number, period: AnalyticsTimelinePeriod): boolean {
    if (!Number.isFinite(timestamp)) return false;
    if (period === 'all') return true;
    const day = this.localTime(timestamp).day;
    const duration = period === 'today' ? 1 : period === '7d' ? 7 : 30;
    const first = dateKey(dayStart(this.asOfDay) - (duration - 1) * dayMs);
    return first <= day && day <= this.asOfDay;
  }

  day(day: string): AnalyticsDayDetail {
    dayStart(day);
    const summary = this.daySummary(day);
    if (!summary.hourlyAvailable) return summary;
    const indexed = this.indexedDays.get(day);
    const hours = Array.from({ length: 24 }, (_, hour) => ({
      hour, usage: this.copyUsage(indexed?.byHour.get(hour)),
    }));
    return { ...summary, hours };
  }

  month(month: string): readonly AnalyticsCalendarDay[] {
    if (!monthPattern.test(month)) throw new RangeError('Expected an analytics month in YYYY-MM format.');
    const start = dayStart(`${month}-01`);
    const days: AnalyticsCalendarDay[] = [];
    for (let date = start; dateKey(date).startsWith(month); date += dayMs) {
      days.push(this.daySummary(dateKey(date)));
    }
    return days;
  }

  months(period: AnalyticsTimelinePeriod = 'all'): readonly AnalyticsCalendarMonth[] {
    const months = new Map<string, AnalyticsCalendarMonth>();
    const days = period === 'all' ? [...this.indexedDays.values()].sort((left, right) => left.day.localeCompare(right.day))
      : this.days(period);
    for (const source of days) {
      const key = source.day.slice(0, 7);
      const month = months.get(key) ?? { month: key, approximate: false, usage: emptyUsageBucket() };
      month.approximate ||= source.approximate;
      mergeUsageBucket(month.usage, source.usage);
      months.set(key, month);
    }
    return [...months.values()];
  }

  private add(key: string, usage: UtcBucketAggregate): void {
    const range = utcBucketRange(key);
    if (!range) return;
    const { start, end } = range;
    const duration = end - start;
    const daily = duration === dayMs;
    const first = this.localTime(start);
    const last = this.localTime(end - 1);
    const split = first.day !== last.day || (!daily && first.hour !== last.hour);
    // A UTC bucket is indivisible. The midpoint assigns it once when it spans local boundaries.
    const destination = split ? this.localTime(start + duration / 2) : first;
    const day = this.ensureDay(destination.day);
    mergeUsageBucket(day.usage, usage);
    if (!daily) {
      const hour = day.byHour.get(destination.hour) ?? emptyUsageBucket();
      mergeUsageBucket(hour, usage);
      day.byHour.set(destination.hour, hour);
    }
    for (const date of new Set([first.day, destination.day, last.day])) {
      const touched = this.ensureDay(date);
      if (daily) touched.hourlyAvailable = false;
      if (split) touched.approximate = true;
    }
  }

  private daySummary(day: string): AnalyticsCalendarDay {
    const indexed = this.indexedDays.get(day);
    return { day, usage: this.copyUsage(indexed?.usage), approximate: indexed?.approximate ?? false,
      hourlyAvailable: indexed?.hourlyAvailable ?? true };
  }

  private ensureDay(day: string): IndexedDay {
    const existing = this.indexedDays.get(day);
    if (existing) return existing;
    const entry = { day, usage: emptyUsageBucket(), approximate: false, hourlyAvailable: true,
      byHour: new Map<number, UtcBucketAggregate>() };
    this.indexedDays.set(day, entry);
    return entry;
  }

  private copyUsage(source: UtcBucketAggregate | undefined): UtcBucketAggregate {
    const usage = emptyUsageBucket();
    if (source) mergeUsageBucket(usage, source);
    return usage;
  }

  private localTime(timestamp: number): LocalTime {
    const parts = this.calendar.formatToParts(timestamp);
    const year = parts.find(part => part.type === 'year')?.value.padStart(4, '0');
    const month = parts.find(part => part.type === 'month')?.value;
    const day = parts.find(part => part.type === 'day')?.value;
    const hour = parts.find(part => part.type === 'hour')?.value;
    if (!year || !month || !day || hour === undefined) throw new RangeError('Invalid analytics calendar time.');
    return { day: `${year}-${month}-${day}`, hour: Number(hour) };
  }
}

function dayStart(day: string): number {
  const timestamp = Date.parse(`${day}T00:00:00.000Z`);
  if (!dayPattern.test(day) || !Number.isFinite(timestamp) || dateKey(timestamp) !== day) {
    throw new RangeError('Expected an analytics day in YYYY-MM-DD format.');
  }
  return timestamp;
}

function dateKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}
