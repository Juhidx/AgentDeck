export function object(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function percentage(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 100;
}
