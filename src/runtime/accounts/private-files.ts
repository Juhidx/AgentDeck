import { lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, win32 } from 'node:path';
import { errorCode, readBoundedFile, RuntimeError } from '../files';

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
    const reading = await readBoundedFile(path, { maxBytes, whole: true, stable: true,
      validate(info) {
        if (privateFile && !ownerOnly(info)) throw new RuntimeError('The account vault file must be accessible only to its owner.');
      },
    });
    return reading.bytes;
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
  if (await windowsVaultLocation(home) === 'outside-profile') {
    warn('The account vault is outside the Windows user profile. Check the directory permissions before storing credentials.');
  }
}

export async function windowsVaultLocation(home: string, platform = process.platform,
  profile = process.env.USERPROFILE || process.env.HOME): Promise<'inside-profile' | 'outside-profile' | 'unknown' | 'not-applicable'> {
  if (platform !== 'win32') return 'not-applicable';
  if (!profile) return 'unknown';
  const [vaultPath, profilePath] = await Promise.all([
    resolveExistingAncestor(home), realpath(profile).catch(() => undefined),
  ]);
  if (!vaultPath || !profilePath) return 'unknown';
  return isInsideWindowsProfile(vaultPath, profilePath) ? 'inside-profile' : 'outside-profile';
}

async function resolveExistingAncestor(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (errorCode(error) !== 'ENOENT' || parent === path) return;
    try {
      // An existing broken junction or symlink is an unknown destination.
      await lstat(path);
      return;
    } catch (missing) {
      if (errorCode(missing) !== 'ENOENT') return;
      const canonicalParent = await resolveExistingAncestor(parent);
      return canonicalParent && join(canonicalParent, basename(path));
    }
  }
}
