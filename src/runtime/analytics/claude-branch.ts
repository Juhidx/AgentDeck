import { redactCredentials } from '../private-text';

export function claudeBranchLabel(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 255 || value === 'HEAD' || value.includes('..') ||
      value.endsWith('.') || redactCredentials(value) !== value) return;
  const segments = value.split('/');
  if (segments.every(segment => /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_.-]*$/u.test(segment) && !segment.endsWith('.lock'))) {
    return value;
  }
}
