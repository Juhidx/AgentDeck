import type { AnalyticsCalendarDay, AnalyticsCalendarMonth, AnalyticsDayDetail, AnalyticsTimelinePeriod,
  AnalyticsTimelineProjection, UtcBucketAggregate } from './analytics';
import { emptyUsageBucket, mergeUsageBucket } from './analytics-buckets';
import { utcBucketRange, utcDayMs as dayMs } from './analytics-utc-buckets';

const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const monthPattern = /^\d{4}-\d{2}$/;
const formatterCache = new Map<string, Intl.DateTimeFormat>();
const maxCachedFormatters = 32;

function cachedCalendar(timeZone: string): Intl.DateTimeFormat {
  const key = timeZone === 'local' ? '' : timeZone;
  const cached = formatterCache.get(key);
  if (cached) return cached;
  const created = new Intl.DateTimeFormat('en', {
    timeZone: key || undefined,
    calendar: 'iso8601', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hourCycle: 'h23',
  });
  if (formatterCache.size >= maxCachedFormatters) {
    const oldest = formatterCache.keys().next().value;
    if (oldest !== undefined) formatterCache.delete(oldest);
  }
  formatterCache.set(key, created);
  return created;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function utcLocalTime(timestamp: number): LocalTime {
  const date = new Date(timestamp);
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = pad2(date.getUTCMonth() + 1);
  const day = pad2(date.getUTCDate());
  return { day: `${year}-${month}-${day}`, hour: date.getUTCHours() };
}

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
  private readonly isUtc: boolean;
  private readonly asOfDayStartMs: number;
  private readonly firstDay7d: string;
  private readonly firstDay30d: string;
  private readonly indexedDays = new Map<string, IndexedDay>();
  private readonly calendar: Intl.DateTimeFormat;

  constructor(buckets: Readonly<Record<string, UtcBucketAggregate>>, { timeZone = 'local', now = Date.now() }: AnalyticsTimelineOptions = {}) {
    this.calendar = cachedCalendar(timeZone);
    this.timeZone = this.calendar.resolvedOptions().timeZone;
    this.isUtc = this.timeZone === 'UTC' || this.timeZone === 'Etc/UTC';
    this.asOfDay = this.localTime(now).day;
    this.asOfDayStartMs = dayStart(this.asOfDay);
    this.firstDay7d = dateKey(this.asOfDayStartMs - 6 * dayMs);
    this.firstDay30d = dateKey(this.asOfDayStartMs - 29 * dayMs);
    for (const [key, usage] of Object.entries(buckets)) this.add(key, usage);
  }

  project(period: AnalyticsTimelinePeriod): AnalyticsTimelineProjection {
    const scope = { timeZone: this.timeZone, asOfDay: this.asOfDay };
    if (period === 'today') return { ...scope, period, day: this.day(this.asOfDay) };
    if (period === 'all') return { ...scope, period, months: this.months() };
    return { ...scope, period, days: this.recentDays(period === '7d' ? 7 : 30) };
  }

  recentDays(count: 7 | 30 | 90 | 365): readonly AnalyticsCalendarDay[] {
    const end = this.asOfDayStartMs;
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
    if (this.isUtc) {
      const duration = period === 'today' ? 1 : period === '7d' ? 7 : 30;
      const startMs = this.asOfDayStartMs - (duration - 1) * dayMs;
      const endMs = this.asOfDayStartMs + dayMs;
      return timestamp >= startMs && timestamp < endMs;
    }
    const day = this.localTime(timestamp).day;
    const first = period === 'today' ? this.asOfDay : period === '7d' ? this.firstDay7d : this.firstDay30d;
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
    if (daily) {
      day.hourlyAvailable = false;
      if (first.day !== destination.day) {
        const touched = this.ensureDay(first.day);
        touched.hourlyAvailable = false;
        if (split) touched.approximate = true;
      }
      if (last.day !== destination.day && last.day !== first.day) {
        const touched = this.ensureDay(last.day);
        touched.hourlyAvailable = false;
        if (split) touched.approximate = true;
      }
      if (split) day.approximate = true;
    } else if (split) {
      day.approximate = true;
      if (first.day !== destination.day) this.ensureDay(first.day).approximate = true;
      if (last.day !== destination.day && last.day !== first.day) this.ensureDay(last.day).approximate = true;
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
    if (this.isUtc) return utcLocalTime(timestamp);
    const parts = this.calendar.formatToParts(timestamp);
    let year: string | undefined;
    let month: string | undefined;
    let day: string | undefined;
    let hour: string | undefined;
    for (const part of parts) {
      if (part.type === 'year') year = part.value.padStart(4, '0');
      else if (part.type === 'month') month = part.value;
      else if (part.type === 'day') day = part.value;
      else if (part.type === 'hour') hour = part.value;
    }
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
