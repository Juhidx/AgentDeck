import { lstat, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { errorCode, hash, readBoundedFile, RuntimeError } from '../files';
import { jobDirectory } from './workspace-paths';

export interface StageFingerprint {
  hash: string | null;
  mode: number | null;
}

export interface StagedFile extends StageFingerprint {
  path: string;
}

export const maxStageFileBytes = 16 * 1024 * 1024;
export const maxStageFiles = 128;
export const maxStagePathBytes = 1024;
export const stageDigestPattern = /^[a-f0-9]{64}$/;

export async function scopedTarget(root: string, path: string): Promise<string> {
  const parts = path.split('/');
  const parent = await jobDirectory(root, parts.slice(0, -1), false);
  return join(parent, parts.at(-1)!);
}

export async function readScopedFile(root: string, path: string, { requireSingleLink = false, maxBytes = maxStageFileBytes } = {}) {
  let target: string;
  try {
    target = await scopedTarget(root, path);
    if (!(await lstat(target)).isFile()) throw new RuntimeError('Relay stage paths must name regular files.');
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    return;
  }
  if (relative(target, await realpath(target)) !== '') throw new RuntimeError('Relay stage files must remain inside their workspace.');
  const { bytes, info } = await readBoundedFile(target, {
    maxBytes,
    whole: true,
    stable: true,
    validate: file => {
      if (requireSingleLink && file.nlink !== 1) throw new RuntimeError('Expected an unshared Relay staged file.');
    },
  });
  return { bytes, mode: info.mode & 0o777 };
}

export function fileRecord(path: string, file: { bytes: Buffer; mode: number } | undefined): StagedFile {
  return { path, hash: file ? hash(file.bytes) : null, mode: file?.mode ?? null };
}

export function sameFingerprint(left: StageFingerprint, right: StageFingerprint): boolean {
  return left.hash === right.hash && left.mode === right.mode;
}
