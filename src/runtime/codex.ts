import { FileHandle, lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { QuotaWindow, CodexQuotaSnapshot } from '../shared/quotas';
import { codexHome } from './paths';

const maxRollouts = 16;
const maxDayFolders = 7;
const initialTailBytes = 256 * 1024;
const maxTailBytes = 8 * 1024 * 1024;

type QuotaReading = Extract<CodexQuotaSnapshot, { status: 'available' }>;

export async function readCodexQuotas(home = codexHome()): Promise<CodexQuotaSnapshot> {
  let newest: QuotaReading | undefined;
  let unreadable = false;

  try {
    for (const path of await recentRollouts(join(home, 'sessions'))) {
      try {
        const reading = await readRollout(path);
        if (reading && (!newest || reading.observedAt >= newest.observedAt)) newest = reading;
      } catch (error) {
        unreadable ||= !isMissing(error);
      }
    }
  } catch {
    unreadable = true;
  }

  return newest ?? { provider: 'codex', status: unreadable ? 'unreadable' : 'no-data' };
}

async function recentRollouts(sessions: string): Promise<string[]> {
  const paths: string[] = [];
  let days = 0;
  collectDays: for (const year of await datedFolders(sessions, /^\d{4}$/)) {
    for (const month of await datedFolders(join(sessions, year), /^\d{2}$/)) {
      const monthPath = join(sessions, year, month);
      for (const day of await datedFolders(monthPath, /^\d{2}$/)) {
        const dayPath = join(monthPath, day);
        for (const entry of await listDirectory(dayPath)) {
          if (entry.isFile() && /^rollout-.+\.jsonl$/.test(entry.name)) paths.push(join(dayPath, entry.name));
        }
        if (++days === maxDayFolders) break collectDays;
      }
    }
  }
  const candidates: Array<{ path: string; modifiedAt: number }> = [];
  for (let index = 0; index < paths.length; index += 32) {
    const batch = await Promise.all(paths.slice(index, index + 32).map(async path => {
      const info = await lstat(path).catch(() => undefined);
      if (info?.isFile()) return { path, modifiedAt: info.mtimeMs };
    }));
    candidates.push(...batch.filter(candidate => candidate !== undefined));
  }
  return candidates.sort((left, right) => right.modifiedAt - left.modifiedAt)
    .slice(0, maxRollouts).map(candidate => candidate.path);
}

async function datedFolders(path: string, pattern: RegExp): Promise<string[]> {
  return (await listDirectory(path))
    .filter(entry => entry.isDirectory() && pattern.test(entry.name))
    .map(entry => entry.name)
    .sort().reverse();
}

async function listDirectory(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function readRollout(path: string): Promise<QuotaReading | undefined> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    // Most rollouts fit the first read. Expand only when recent tool output has pushed the quota record farther back.
    for (const bytes of [initialTailBytes, 1024 * 1024, maxTailBytes]) {
      const tail = await readTail(file, size, bytes);
      let newest: QuotaReading | undefined;
      for (const line of tail.split('\n')) {
        const reading = parseQuotaLine(line);
        if (reading && (!newest || reading.observedAt >= newest.observedAt)) newest = reading;
      }
      if (newest || size <= bytes) return newest;
    }
  } finally {
    await file.close();
  }
}

async function readTail(file: FileHandle, size: number, bytes: number): Promise<string> {
  const start = Math.max(0, size - bytes);
  const position = start > 0 ? start - 1 : 0;
  const buffer = Buffer.alloc(size - position);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await file.read(buffer, length, buffer.length - length, position + length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  const tail = buffer.subarray(0, length);
  if (start === 0) return tail.toString('utf8');

  // The first record is partial unless the byte preceding the tail was a newline.
  const firstNewline = tail.indexOf(10);
  return firstNewline === -1 ? '' : tail.subarray(firstNewline + 1).toString('utf8');
}

function parseQuotaLine(line: string): QuotaReading | undefined {
  if (!line.includes('"token_count"') || !line.includes('"rate_limits"')) return;

  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    // The active Codex process may still be writing its last line.
    return;
  }

  const message = record(entry);
  const payload = record(message?.payload);
  if (message?.type !== 'event_msg' || payload?.type !== 'token_count') return;

  const timestamp = message.timestamp;
  const time = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
  if (!Number.isFinite(time)) return;

  const limits = record(payload.rate_limits);
  const windows: QuotaWindow[] = [];
  for (const kind of ['primary', 'secondary'] as const) {
    const window = parseWindow(kind, limits?.[kind], time);
    if (window) windows.push(window);
  }

  if (windows.length > 0) {
    return { provider: 'codex', status: 'available', observedAt: new Date(time).toISOString(), windows };
  }
}

function parseWindow(kind: QuotaWindow['kind'], value: unknown, time: number): QuotaWindow | undefined {
  const window = record(value);
  if (!finiteNumber(window?.used_percent)) return;

  const reset = window.resets_at;
  const relativeReset = window.resets_in_seconds;
  let resetTime = NaN;
  if (finiteNumber(reset) && reset > 0) {
    resetTime = reset < 1e12 ? reset * 1000 : reset;
  } else if (finiteNumber(relativeReset) && relativeReset >= 0) {
    resetTime = time + relativeReset * 1000;
  }

  const resetDate = new Date(resetTime);
  const duration = window.window_minutes;
  return {
    kind,
    usedPercent: Math.max(0, Math.min(100, window.used_percent)),
    durationMinutes: finiteNumber(duration) && duration > 0 ? duration : null,
    resetsAt: Number.isNaN(resetDate.getTime()) ? null : resetDate.toISOString(),
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
