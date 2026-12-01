import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { errorCode, RuntimeError } from '../files';

export async function accountDirectory(home: string, folders: readonly string[], create = false): Promise<boolean> {
  if (create) await mkdir(home, { recursive: true, mode: 0o700 });
  let directory = home;
  for (const folder of folders) {
    directory = join(directory, folder);
    if (create) {
      await mkdir(directory, { mode: 0o700 }).catch(error => {
        if (errorCode(error) !== 'EEXIST') throw error;
      });
    }
    try {
      const info = await lstat(directory);
      if (!info.isDirectory()) throw new RuntimeError('The account vault requires a regular directory.');
      if (!ownerOnly(info)) throw new RuntimeError('The account vault directory must be accessible only to its owner.');
    } catch (error) {
      if (errorCode(error) === 'ENOENT' && !create) return false;
      throw error;
    }
  }
  return true;
}

export async function readAccountFile(path: string, maxBytes: number, privateFile = false): Promise<Buffer | undefined> {
  try {
    const listed = await lstat(path);
    if (!listed.isFile()) throw new RuntimeError('Expected a regular account file.');
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || listed.ino !== info.ino || listed.dev !== info.dev) {
        throw new RuntimeError('The account file changed while being read.');
      }
      if (info.size > maxBytes) throw new RuntimeError('The account file exceeds the supported size.');
      if (privateFile && !ownerOnly(info)) throw new RuntimeError('The account vault file must be accessible only to its owner.');
      const bytes = Buffer.alloc(info.size + 1);
      let total = 0;
      while (total < bytes.length) {
        const { bytesRead } = await file.read(bytes, total, bytes.length - total, total);
        if (!bytesRead) break;
        total += bytesRead;
      }
      const after = await file.stat();
      if (total !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
        throw new RuntimeError('The account file changed while being read.');
      }
      return bytes.subarray(0, total);
    } finally {
      await file.close();
    }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
}

function ownerOnly(info: { mode: number; uid: number }): boolean {
  return process.platform === 'win32' || ((info.mode & 0o077) === 0 && (!process.getuid || info.uid === process.getuid()));
}

export function isInsideWindowsProfile(home: string, profile: string): boolean {
  const relative = win32.relative(win32.resolve(profile), win32.resolve(home));
  return relative !== '..' && !relative.startsWith('..\\') && !win32.isAbsolute(relative);
}

export async function warnWindowsVaultLocation(home: string, warn: (message: string) => void): Promise<void> {
  if (process.platform !== 'win32') return;
  const profile = process.env.USERPROFILE || process.env.HOME;
  if (!profile) return;
  const [vaultPath, profilePath] = await Promise.all([
    realpath(home).catch(() => home), realpath(profile).catch(() => profile),
  ]);
  if (!isInsideWindowsProfile(vaultPath, profilePath)) {
    warn('The account vault is outside the Windows user profile. Check the directory permissions before storing credentials.');
  }
}
