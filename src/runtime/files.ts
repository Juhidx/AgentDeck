import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

export class RuntimeError extends Error {}

export async function localDirectory(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
}

export function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

export function errorCodeSuffix(error: unknown): string {
  const code = errorCode(error);
  return code && /^[A-Z][A-Z0-9_]{1,31}$/.test(code) ? ` (${code})` : '';
}

export function hash(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function object(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export interface FileSnapshot {
  content: Buffer | null;
  mode: number;
}

export async function readSnapshot(path: string): Promise<FileSnapshot> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new RuntimeError('Expected a regular file. No changes were made to that file.');
    return { content: await readFile(path), mode: info.mode & 0o777 };
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    return { content: null, mode: 0o600 };
  }
}

export function fingerprint(snapshot: FileSnapshot): string | null {
  return snapshot.content === null ? null : hash(snapshot.content);
}

interface WriteOptions {
  mode?: number;
  createOnly?: boolean;
  tempDir?: string;
  beforePublish?: () => Promise<void>;
}

export async function writeAtomically(path: string, content: string | Buffer, options: WriteOptions = {}): Promise<void> {
  const temporary = join(options.tempDir ?? dirname(path), `.agentdeck-${randomUUID()}.tmp`);
  await writeExclusive(temporary, content, options.mode);
  try {
    if (!options.createOnly) {
      await renameWithRetry(temporary, path, options.beforePublish);
      return;
    }

    await options.beforePublish?.();
    try {
      // A hard link publishes a complete file and fails if the target already exists.
      await link(temporary, path);
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes(errorCode(error) ?? '')) throw error;
      // Restricted filesystems may allow exclusive creates even when they reject hard links.
      await options.beforePublish?.();
      await writeExclusive(path, content, options.mode);
    }
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

async function writeExclusive(path: string, content: string | Buffer, mode = 0o600): Promise<void> {
  const file = await open(path, 'wx', mode);
  try {
    try {
      await file.writeFile(content);
      if (process.platform !== 'win32') await file.chmod(mode);
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    await unlink(path).catch(() => undefined);
    throw error;
  }
}

export async function renameWithRetry(from: string, to: string, beforePublish?: () => Promise<void>): Promise<void> {
  for (const delay of [20, 40, 80, 160, 0]) {
    await beforePublish?.();
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!delay || process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(errorCode(error) ?? '')) throw error;
      await setTimeout(delay);
    }
  }
}
