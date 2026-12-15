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

export function sameDataValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (!sameDataValue(left[i], right[i])) return false;
    }
    return true;
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const aKeys = Object.keys(a).filter(key => a[key] !== undefined);
  const bKeys = Object.keys(b).filter(key => b[key] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(b, key) || !sameDataValue(a[key], b[key])) return false;
  }
  return true;
}
