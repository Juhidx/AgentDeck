import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { errorCode, RuntimeError } from '../files';

export async function canonicalDirectory(path: string): Promise<string> {
  if (!absoluteLocalPath(path)) throw new RuntimeError('Relay requires an absolute local directory.');
  const canonical = await realpath(path);
  if (!absoluteLocalPath(canonical) || !(await lstat(canonical)).isDirectory()) {
    throw new RuntimeError('Relay requires an absolute local directory.');
  }
  return canonical;
}

export function absoluteLocalPath(path: string): boolean {
  return !/[\0\r\n]/.test(path) && isAbsolute(path) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/][^:]*$/i.test(path));
}

export async function jobDirectory(root: string, parts: readonly string[], create: boolean): Promise<string> {
  let directory = root;
  for (const part of parts) {
    directory = join(directory, part);
    if (create) await mkdir(directory, { mode: 0o700 }).catch(error => {
      if (errorCode(error) !== 'EEXIST') throw error;
    });
    if (!(await lstat(directory)).isDirectory() || relative(directory, await realpath(directory)) !== '') {
      throw new RuntimeError('Relay job directories must remain inside their workspace.');
    }
  }
  return directory;
}
