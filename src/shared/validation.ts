export function object(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function percentage(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 100;
}

export function validBearer(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z\d._~+/=-]{10,16384}$/i.test(value);
}

export function timestampMillis(value: unknown): number | undefined {
  if (typeof value !== 'string') return;
  const millis = Date.parse(value);
  if (Number.isFinite(millis)) return millis;
}

export function isoFromMillis(millis: number): string | undefined {
  const date = new Date(millis);
  if (Number.isFinite(date.getTime())) return date.toISOString();
}

export function isoTimestamp(value: unknown): string | undefined {
  const millis = timestampMillis(value);
  if (millis !== undefined) return isoFromMillis(millis);
}

export function zonedIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return isoTimestamp(value);
}

export function providerUsageTimestamp(value: unknown): string | undefined {
  const numeric = typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : value;
  return typeof numeric === 'number' && numeric > 0
    ? isoFromMillis(numeric < 1e12 ? numeric * 1000 : numeric) : zonedIsoTimestamp(numeric);
}

export function numericField(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d{1,10}$/.test(value)) return Number(value);
}
