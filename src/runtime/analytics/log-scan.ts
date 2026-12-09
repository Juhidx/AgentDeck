import type { Stats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { IndexingProgress } from '../../shared/analytics';
import { errorCode, FileReplacedError, openRegularFile, RuntimeError } from '../files';
import type { AnalyticsScanFile, AnalyticsScanRequest, AnalyticsScanResult, AnalyticsScannedFile, ScanCursor } from './worker-contract';

const scanConcurrency = 8;
const chunkBytes = 64 * 1024;
const defaultBudget = 32 * 1024 * 1024;
const maxBudget = 256 * 1024 * 1024;
const maxFiles = 16_384;
const handlePattern = /^[a-f0-9]{64}$/;

interface ManifestFile {
  handle: string;
  path: string;
  info: Stats;
}

function sourcePath(root: string, value: string): string {
  const parts = value.split(/[\\/]/);
  if (!value.endsWith('.jsonl') || isAbsolute(value) || parts.some(part => !part || part === '.' || part === '..' || /[:\0]/.test(part))) {
    throw new RuntimeError('Invalid analytics source path.');
  }
  return join(root, ...parts);
}

async function listSources(root: string, files: readonly AnalyticsScanFile[], signal: AbortSignal): Promise<ManifestFile[]> {
  const manifest: (ManifestFile | undefined)[] = new Array<ManifestFile | undefined>(files.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(scanConcurrency, files.length) }, async () => {
    while (next < files.length) {
      signal.throwIfAborted();
      const position = next++;
      const file = files[position];
      if (!file) continue;
      const path = sourcePath(root, file.relativePath);
      try {
        const info = await lstat(path);
        if (!info.isFile() || relative(path, await realpath(path)) !== '') continue;
        manifest[position] = { path, info, handle: file.handle };
      } catch (error) {
        if (!missingSource(error)) throw error;
      }
    }
  }));
  return manifest.filter((file): file is ManifestFile => file !== undefined);
}

function missingSource(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
}

function cursor(info: Stats, byteOffset: number): ScanCursor {
  return { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, byteOffset };
}

function canResume(info: Stats, previous: ScanCursor | undefined): previous is ScanCursor {
  return !!previous && previous.dev === info.dev && previous.ino === info.ino && previous.size <= info.size &&
    Number.isSafeInteger(previous.byteOffset) && previous.byteOffset >= 0 && previous.byteOffset <= previous.size &&
    (previous.size < info.size || previous.mtimeMs === info.mtimeMs);
}

async function scanFile(source: ManifestFile, previous: ScanCursor | undefined, maxBytes: number,
  signal: AbortSignal, readProgress: (bytes: number) => void): Promise<AnalyticsScannedFile | undefined> {
  const resume = canResume(source.info, previous);
  const start = resume ? previous.byteOffset : 0;
  const reset = !!previous && !resume;
  if (start === source.info.size || maxBytes === 0) {
    return { cursor: cursor(source.info, start), completeLines: 0, reset };
  }
  try {
    const { file, info } = await openRegularFile(source.path);
    try {
      if (info.dev !== source.info.dev || info.ino !== source.info.ino || info.size < source.info.size ||
          (info.size === source.info.size && info.mtimeMs !== source.info.mtimeMs) ||
          relative(source.path, await realpath(source.path)) !== '') return undefined;

      const buffer = Buffer.alloc(Math.min(chunkBytes, maxBytes, source.info.size - start));
      const end = start + Math.min(maxBytes, source.info.size - start);
      let position = start;
      let checkpoint = start;
      let completeLines = 0;
      while (position < end) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - position), position);
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        let newline = chunk.indexOf(10);
        while (newline >= 0) {
          checkpoint = position + newline + 1;
          completeLines++;
          newline = chunk.indexOf(10, newline + 1);
        }
        position += bytesRead;
        readProgress(bytesRead);
      }
      signal.throwIfAborted();
      const after = await file.stat();
      const listed = await lstat(source.path);
      if (!listed.isFile() || listed.dev !== info.dev || listed.ino !== info.ino ||
          after.size < info.size || (after.size === info.size && after.mtimeMs !== info.mtimeMs) ||
          relative(source.path, await realpath(source.path)) !== '') return undefined;
      return { cursor: cursor(source.info, checkpoint), completeLines, reset };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (!(error instanceof FileReplacedError) && !missingSource(error)) throw error;
  }
}

export async function scanAnalyticsLogs(request: AnalyticsScanRequest, signal: AbortSignal,
  onProgress: (progress: IndexingProgress) => void): Promise<AnalyticsScanResult> {
  const root = resolve(request.root);
  const cap = request.maxBytes ?? defaultBudget;
  if (!isAbsolute(request.root) || !Number.isSafeInteger(cap) || cap < 1 || cap > maxBudget || request.files.length > maxFiles) {
    throw new RuntimeError('Invalid analytics scan budget or root.');
  }
  const handles = new Set<string>();
  for (const file of request.files) {
    if (!handlePattern.test(file.handle) || handles.has(file.handle)) throw new RuntimeError('Invalid analytics source handle.');
    handles.add(file.handle);
  }
  signal.throwIfAborted();
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory()) {
    throw new RuntimeError('The analytics source root must be a regular directory.');
  }
  const canonicalRoot = await realpath(root);
  const canonicalInfo = await lstat(canonicalRoot);
  if (!canonicalInfo.isDirectory() || canonicalInfo.dev !== rootInfo.dev || canonicalInfo.ino !== rootInfo.ino) {
    throw new RuntimeError('The analytics source root changed during discovery.');
  }
  const manifest = await listSources(canonicalRoot, request.files, signal);
  const files: Record<string, AnalyticsScannedFile> = {};
  let filesCompleted = 0;
  let bytesRead = 0;
  let lastReport = -Infinity;
  let budgetExhausted = false;
  const progress = (state: IndexingProgress['state']) => {
    const now = performance.now();
    if (state === 'indexing' && now - lastReport < 250) return;
    lastReport = now;
    onProgress({ state, filesCompleted, filesTotal: manifest.length, bytesRead });
  };
  progress('indexing');
  for (const source of manifest) {
    signal.throwIfAborted();
    const available = cap - bytesRead;
    const previous = request.previous[source.handle];
    const start = canResume(source.info, previous) ? previous.byteOffset : 0;
    if (source.info.size - start > available) budgetExhausted = true;
    if (available === 0 && source.info.size !== start) continue;
    const scanned = await scanFile(source, previous, available, signal, bytes => {
      bytesRead += bytes;
      progress('indexing');
    });
    if (scanned) files[source.handle] = scanned;
    filesCompleted++;
    progress('indexing');
  }
  signal.throwIfAborted();
  progress('complete');
  return { files, bytesRead, budgetExhausted };
}
