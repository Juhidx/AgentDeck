import { posix, win32 } from 'node:path';

export function validProjectLabel(value: unknown): value is string {
  return typeof value === 'string' && value !== '.' && value !== '..' && value.trim() === value &&
    /^[\p{L}\p{M}\p{N}_. -]{1,80}$/u.test(value);
}

export function workspaceLabel(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4096) return;
  const paths = /^[a-z]:|^\\\\/i.test(value) ? win32 : posix;
  if (!paths.isAbsolute(value)) return;
  const label = paths.basename(value);
  if (validProjectLabel(label)) return label;
}
