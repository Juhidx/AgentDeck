import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { errorCode, RuntimeError } from './files';

export function absoluteLocalPath(path: unknown): path is string {
  return typeof path === 'string' && !/[\0\r\n]/.test(path) && isAbsolute(path) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/][^:]*$/i.test(path));
}

export async function canonicalDirectory(path: string, message = 'Relay requires an absolute local directory.'): Promise<string> {
  if (!absoluteLocalPath(path)) throw new RuntimeError(message);
  const canonical = await realpath(path);
  if (!absoluteLocalPath(canonical) || !(await lstat(canonical)).isDirectory()) {
    throw new RuntimeError(message);
  }
  return canonical;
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

export async function regularChildDirectory(parent: string, parts: readonly string[]): Promise<string | undefined> {
  for (const part of parts) {
    parent = join(parent, part);
    const info = await lstat(parent).catch(() => undefined);
    if (!info?.isDirectory()) return;
  }
  if (relative(parent, await realpath(parent)) === '') return parent;
}
