import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from 'node:fs';
import { link, lstat, open, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
export { object } from '../shared/validation';

export class RuntimeError extends Error {}
export class FileReplacedError extends RuntimeError {}

export async function fileStamp(path: string): Promise<string | undefined> {
  try {
    return statStamp(await lstat(path));
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

export function statStamp(info: Stats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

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

export function ignoreMissing(error: unknown): undefined {
  const code = errorCode(error);
  if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
  throw error;
}

export function ignoreMissingOrTransient(error: unknown): undefined {
  const code = errorCode(error);
  if (code === 'ENOENT' || code === 'ENOTDIR' || isTransientFileError(error)) return undefined;
  throw error;
}

export function isTransientFileError(error: unknown): boolean {
  if (error instanceof FileReplacedError) return true;
  const code = errorCode(error);
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

export function diagnosticCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(value) ? value : undefined;
}

export function errorCodeSuffix(error: unknown): string {
  const code = diagnosticCode(errorCode(error));
  return code ? ` (${code})` : '';
}

export function hash(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function compactJson(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

export async function openRegularFile(path: string, mode: 'read' | 'append' = 'read'): Promise<{ file: FileHandle; info: Stats }> {
  const listed = await lstat(path);
  if (!listed.isFile()) throw new RuntimeError('Expected a regular file.');
  const access = mode === 'append' ? constants.O_WRONLY | constants.O_APPEND : constants.O_RDONLY;
  const file = await open(path, access | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || listed.dev !== info.dev || listed.ino !== info.ino) {
      throw new FileReplacedError('The file changed while being opened.');
    }
    return { file, info };
  } catch (error) {
    await file.close();
    throw error;
  }
}

interface FileSlice {
  maxBytes: number;
  offset?: number;
  tail?: boolean;
}

interface BoundedRead extends FileSlice {
  whole?: boolean;
  stable?: boolean;
  validate?: (info: Stats) => void;
}

export async function readFileSlice(file: FileHandle, size: number, { maxBytes, offset = 0, tail }: FileSlice) {
  const start = tail ? Math.max(0, size - maxBytes) : offset;
  const buffer = Buffer.alloc(Math.min(maxBytes, Math.max(0, size - start)));
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await file.read(buffer, length, buffer.length - length, start + length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return { bytes: buffer.subarray(0, length), offset: start };
}

export function readBoundedTextSync(filePath: string, maxBytes: number): string | undefined {
  let fd: number | undefined;
  try {
    const before = lstatSync(filePath);
    if (!before.isFile() || before.size > maxBytes) return undefined;
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes || info.dev !== before.dev || info.ino !== before.ino) return undefined;
    const buffer = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < info.size) {
      const read = readSync(fd, buffer, offset, info.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return buffer.toString('utf8', 0, offset);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on read-only metadata probe.
      }
    }
  }
}

export async function readBoundedFile(path: string, options: BoundedRead) {
  const { file, info } = await openRegularFile(path);
  try {
    if (options.whole && info.size > options.maxBytes) throw new RuntimeError('The file exceeds the supported size.');
    options.validate?.(info);
    const result = await readFileSlice(file, info.size, options);
    if (options.stable) {
      const after = await file.stat();
      const expected = Math.min(options.maxBytes, Math.max(0, info.size - result.offset));
      if (result.bytes.length !== expected || after.size !== info.size ||
          after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
        throw new FileReplacedError('The file changed while being read.');
      }
    }
    return { ...result, info };
  } finally {
    await file.close();
  }
}

export interface FileSnapshot {
  content: Buffer | null;
  mode: number;
}

export async function readSnapshot(path: string): Promise<FileSnapshot> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { file, info } = await openRegularFile(path);
      try {
        if (info.size > 4 * 1024 * 1024) {
          throw new RuntimeError('Expected a regular file. No changes were made to that file.');
        }
        const { bytes } = await readFileSlice(file, info.size, { maxBytes: 4 * 1024 * 1024 });
        return { content: bytes, mode: info.mode & 0o777 };
      } finally {
        await file.close();
      }
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return { content: null, mode: 0o600 };
      if (error instanceof FileReplacedError && attempt < 2) continue;
      if (error instanceof RuntimeError && !(error instanceof FileReplacedError)) {
        throw new RuntimeError('Expected a regular file. No changes were made to that file.');
      }
      throw error;
    }
  }
  throw new FileReplacedError('The file changed while being opened.');
}

export function fingerprint(snapshot: FileSnapshot): string | null {
  return snapshot.content === null ? null : hash(snapshot.content);
}

// Call while holding the state's write lock. The account vault keeps its original
// index so a damaged index cannot be mistaken for an empty vault.
export async function quarantineCorruptFile(path: string, content: Buffer, {
  keepOriginal = false, clock = Date.now, limit = 3,
}: { keepOriginal?: boolean; clock?: () => number; limit?: number } = {}): Promise<void> {
  const directory = dirname(path);
  const prefix = `${basename(path)}.corrupt-`;
  const copies = (await localDirectory(directory)).flatMap(entry => {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) return [];
    const epoch = entry.name.slice(prefix.length);
    return /^\d{1,15}$/.test(epoch) ? [{ path: join(directory, entry.name), epoch: Number(epoch) }] : [];
  }).sort((left, right) => right.epoch - left.epoch);
  const newest = copies[0];
  const previous = newest && await readBoundedFile(newest.path, { maxBytes: content.length, whole: true }).catch(() => undefined);
  const duplicate = previous?.bytes.equals(content);
  if (!duplicate) {
    const epoch = Math.max(clock(), (newest?.epoch ?? -1) + 1);
    await writeAtomically(`${path}.corrupt-${epoch}`, content, { createOnly: true });
  }
  for (const old of copies.slice(duplicate ? limit : limit - 1)) {
    await unlink(old.path).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
  }
  if (!keepOriginal) await unlinkWithRetry(path);
}

interface WriteOptions {
  mode?: number;
  createOnly?: boolean;
  tempDir?: string;
  beforePublish?: () => Promise<void>;
  sync?: boolean;
}

export async function writeAtomically(path: string, content: string | Buffer, options: WriteOptions = {}): Promise<void> {
  const temporary = join(options.tempDir ?? dirname(path), `.agentdeck-${randomUUID()}.tmp`);
  await writeExclusive(temporary, content, options.mode, options.sync);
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
      await writeExclusive(path, content, options.mode, options.sync);
    }
  } finally {
    await unlinkWithRetry(temporary).catch(() => undefined);
  }
}

async function writeExclusive(path: string, content: string | Buffer, mode = 0o600, sync = true): Promise<void> {
  const file = await open(path, 'wx', mode);
  try {
    try {
      await file.writeFile(content);
      if (process.platform !== 'win32') await file.chmod(mode);
      if (sync) await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    await unlink(path).catch(() => undefined);
    throw error;
  }
}

export async function renameWithRetry(from: string, to: string, beforePublish?: () => Promise<void>): Promise<void> {
  return retryWindowsFileMutation(() => rename(from, to), beforePublish);
}

export async function unlinkWithRetry(path: string, beforeUnlink?: () => Promise<void>): Promise<void> {
  return retryWindowsFileMutation(() => unlink(path), beforeUnlink);
}

export async function removeEmptyDirectoryWithRetry(path: string): Promise<void> {
  return retryWindowsFileMutation(() => rmdir(path));
}

async function retryWindowsFileMutation(mutate: () => Promise<void>, verify?: () => Promise<void>): Promise<void> {
  for (const delay of [20, 40, 80, 160, 0]) {
    await verify?.();
    try {
      await mutate();
      return;
    } catch (error) {
      if (!delay || process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(errorCode(error) ?? '')) throw error;
      await setTimeout(delay);
    }
  }
}
