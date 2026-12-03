import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';

export function pathDirectories(path = process.env.PATH ?? ''): string[] {
  return path.split(delimiter).map(directory => directory.trim().replace(/^"(.*)"$/, '$1')).filter(isAbsolute);
}

export async function executablePath(path: string, canonical = false): Promise<string | undefined> {
  try {
    const target = canonical ? await realpath(path) : path;
    if (!(await stat(target)).isFile()) return;
    if (process.platform !== 'win32') await access(target, constants.X_OK);
    return target;
  } catch {
    // Missing or inaccessible candidates allow discovery to continue.
  }
}

export async function findExecutable(directories: readonly string[], names: readonly string[],
  accepts: (path: string) => boolean = () => true): Promise<string | undefined> {
  for (const directory of new Set(directories)) {
    if (!isAbsolute(directory)) continue;
    for (const name of names) {
      const path = join(directory, name);
      if (accepts(path) && await executablePath(path)) return path;
    }
  }
}
