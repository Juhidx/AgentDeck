import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, parse } from 'node:path';

export function pathDirectories(path = process.env.PATH ?? ''): string[] {
  return path.split(delimiter).map(directory => directory.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter(isFullyQualified);
}

function isFullyQualified(directory: string): boolean {
  // Windows treats a leading separator as absolute even though it uses the current drive.
  return isAbsolute(directory) && (process.platform !== 'win32' || parse(directory).root.length > 1);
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
    if (!isFullyQualified(directory)) continue;
    for (const name of names) {
      const path = join(directory, name);
      if (accepts(path) && await executablePath(path)) return path;
    }
  }
}
