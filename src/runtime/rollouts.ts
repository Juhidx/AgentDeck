import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { eventIdentifier } from '../shared/events';
import { errorCode } from './files';

export function rolloutSessionId(path: string): string | undefined {
  return eventIdentifier(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/.exec(basename(path))?.[1]);
}

export async function localDirectory(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
}

export async function listCodexRollouts(sessionsDirectory: string, dayLimit: number): Promise<string[]> {
  const paths: string[] = [];
  let days = 0;
  for (const year of await datedFolders(sessionsDirectory, /^\d{4}$/)) {
    const yearPath = join(sessionsDirectory, year);
    for (const month of await datedFolders(yearPath, /^\d{2}$/)) {
      const monthPath = join(yearPath, month);
      for (const day of await datedFolders(monthPath, /^\d{2}$/)) {
        const dayPath = join(monthPath, day);
        const previousCount = paths.length;
        for (const entry of await localDirectory(dayPath)) {
          if (entry.isFile() && /^rollout-.+\.jsonl$/.test(entry.name)) paths.push(join(dayPath, entry.name));
        }
        if (paths.length > previousCount && ++days === dayLimit) return paths;
      }
    }
  }
  return paths;
}

async function datedFolders(path: string, pattern: RegExp): Promise<string[]> {
  return (await localDirectory(path)).filter(entry => entry.isDirectory() && pattern.test(entry.name))
    .map(entry => entry.name).sort().reverse();
}
