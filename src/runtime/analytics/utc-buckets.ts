export const utcHourMs = 60 * 60 * 1000;
export const utcDayMs = 24 * utcHourMs;

export function utcBucketRange(key: string): { start: number; end: number } | undefined {
  const hourly = /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(key);
  if (!hourly && !/^\d{4}-\d{2}-\d{2}$/.test(key)) return;
  const stamp = hourly ? `${key}:00:00.000Z` : `${key}T00:00:00.000Z`;
  const start = Date.parse(stamp);
  if (Number.isFinite(start) && new Date(start).toISOString() === stamp) {
    return { start, end: start + (hourly ? utcHourMs : utcDayMs) };
  }
}
