import type { Stats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { IndexingProgress } from '../../shared/analytics';
import { errorCode, FileReplacedError, openRegularFile, RuntimeError } from '../files';
import { decodeAntigravityStep } from './antigravity-usage';
import { ClaudeProjectResolver } from './claude-projects';
import { ClaudeUsageDecoder } from './claude-usage';
import { CodexUsageDecoder } from './codex-usage';
import { RolloutFingerprint } from './rollout-fingerprint';
import type { AnalyticsScanFile, AnalyticsScanRequest, AnalyticsScanResult, AnalyticsScannedFile, ScanCursor } from './worker-contract';
import { hasNativeZstd, streamZstdLines } from './zstd';

const scanConcurrency = 8;
const chunkBytes = 64 * 1024;
const defaultBudget = 32 * 1024 * 1024;
const maxBudget = 256 * 1024 * 1024;
const maxFiles = 16_384;
const maxDecodedRecords = 16_384;
const maxDecodedLineBytes = 1024 * 1024;
const handlePattern = /^[a-f0-9]{64}$/;

interface ManifestFile extends AnalyticsScanFile {
  path: string;
  info: Stats;
}

function sourcePath(root: string, value: string, allowZst: boolean): string {
  const parts = value.split(/[\\/]/);
  const validExt = value.endsWith('.jsonl') || (allowZst && value.endsWith('.jsonl.zst'));
  if (!validExt || isAbsolute(value) || parts.some(part => !part || part === '.' || part === '..' || /[:\0]/.test(part))) {
    throw new RuntimeError('Invalid analytics source path.');
  }
  return join(root, ...parts);
}

async function listSources(root: string, files: readonly AnalyticsScanFile[], allowZst: boolean, signal: AbortSignal): Promise<ManifestFile[]> {
  const manifest: (ManifestFile | undefined)[] = new Array<ManifestFile | undefined>(files.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(scanConcurrency, files.length) }, async () => {
    while (next < files.length) {
      signal.throwIfAborted();
      const position = next++;
      const file = files[position];
      if (!file) continue;
      const path = sourcePath(root, file.relativePath, allowZst);
      try {
        const info = await lstat(path);
        if (!info.isFile() || relative(path, await realpath(path)) !== '') continue;
        manifest[position] = { ...file, path, info };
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

function cursor(info: Stats, byteOffset: number, discardingLine = false): ScanCursor {
  return { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, byteOffset,
    ...(discardingLine && { discardingLine: true }) };
}

function canResume(info: Stats, previous: ScanCursor | undefined): previous is ScanCursor {
  return !!previous && previous.dev === info.dev && previous.ino === info.ino && previous.size <= info.size &&
    Number.isSafeInteger(previous.byteOffset) && previous.byteOffset >= 0 && previous.byteOffset <= previous.size &&
    (previous.size < info.size || previous.mtimeMs === info.mtimeMs);
}

function scanOffsets(info: Stats, previous: ScanCursor | undefined, verifyCopies: boolean) {
  const resume = canResume(info, previous) ? previous : undefined;
  const usageStart = resume?.byteOffset ?? 0;
  const content = resume?.content;
  const verified = !!content?.digest && resume?.size === info.size;
  const hashing = (verifyCopies || !!previous?.content) && !verified;
  const readStart = hashing ? Math.min(usageStart, content?.offset ?? 0) : usageStart;
  return { resume, usageStart, content, hashing, readStart };
}

class BoundedUsageLine {
  private buffer: Buffer | undefined;
  private length = 0;

  constructor(private readonly decode: (line: Buffer) => void, private discarding: boolean) {}

  get discardingLine(): boolean {
    return this.discarding;
  }

  accept(segment: Buffer, complete: boolean): void {
    this.discarding ||= this.length + segment.length > maxDecodedLineBytes;
    if (this.discarding) {
      if (complete) {
        this.discarding = false;
        this.length = 0;
      }
      return;
    }
    if (complete && this.length === 0) return this.decode(segment);

    const requiredLength = this.length + segment.length;
    if (!this.buffer || this.buffer.length < requiredLength) {
      const buffer = Buffer.alloc(Math.max(chunkBytes, requiredLength, (this.buffer?.length ?? 0) * 2));
      this.buffer?.copy(buffer, 0, 0, this.length);
      this.buffer = buffer;
    }
    const buffer = this.buffer;
    segment.copy(buffer, this.length);
    this.length += segment.length;
    if (complete) {
      const line = buffer.subarray(0, this.length);
      this.length = 0;
      this.decode(line);
    }
  }
}

interface ScanLimits {
  bytes: number;
  records: number;
}

type DecodedUsage = Pick<AnalyticsScannedFile, 'codex' | 'claude' | 'antigravity'>;

class UsageScan<Record> {
  private readonly records: Record[] = [];

  constructor(private readonly decode: (line: Buffer) => Record | undefined,
    private readonly result: (records: readonly Record[]) => DecodedUsage,
    private readonly isComplete = () => false) {}

  accept(line: Buffer): void {
    const record = this.decode(line);
    if (record) this.records.push(record);
  }

  needsRecords(limit: number): boolean {
    return this.records.length < limit && !this.isComplete();
  }

  checkpoint(): DecodedUsage {
    return this.result(this.records);
  }
}

function usageScan(request: AnalyticsScanRequest, { handle, relativePath }: ManifestFile, resume: boolean, projects?: ClaudeProjectResolver) {
  if (request.codex) {
    const { previous, proofTargets, sessionNamespace } = request.codex;
    const decoder = new CodexUsageDecoder(resume ? previous[handle] : undefined, proofTargets?.[handle], sessionNamespace, projects);
    return new UsageScan(line => decoder.decode(line), records => {
      const proofs = decoder.proofs();
      return { codex: { state: decoder.state(), records, ...(proofs && { proofs }) } };
    }, () => decoder.proofsComplete);
  }
  if (request.claude && projects) {
    const decoder = new ClaudeUsageDecoder(request.claude.identityNamespace, projects, relativePath, request.claude.analyzeContent);
    return new UsageScan(line => decoder.decode(line), records => ({ claude: decoder.checkpoint(records) }));
  }
  if (request.antigravity) return new UsageScan(decodeAntigravityStep, records => ({ antigravity: records }));
}

async function scanZstdFile(
  source: ManifestFile,
  request: AnalyticsScanRequest,
  signal: AbortSignal,
  readProgress: (bytes: number) => void,
  onZstdUnsupported: () => void,
  claudeProjects?: ClaudeProjectResolver,
): Promise<AnalyticsScannedFile | undefined> {
  const previous = request.previous[source.handle];
  const resume = canResume(source.info, previous) ? previous : undefined;
  const reset = !!previous && !resume;
  if (resume && resume.byteOffset === source.info.size) {
    const usage = usageScan(request, source, true, claudeProjects);
    return { cursor: cursor(source.info, source.info.size, false), completeLines: 0, reset, ...usage?.checkpoint() };
  }
  if (!hasNativeZstd()) {
    onZstdUnsupported();
    return undefined;
  }
  const usage = usageScan(request, source, false, claudeProjects);
  const line = usage && new BoundedUsageLine(segment => usage.accept(segment), false);
  let result;
  try {
    result = await streamZstdLines(
      source.path,
      source.info.size,
      signal,
      (segment, complete) => line?.accept(segment, complete),
      readProgress,
      { expectedInfo: source.info },
    );
  } catch (error) {
    if (error instanceof FileReplacedError || missingSource(error)) return undefined;
    throw error;
  }
  if (result.status === 'zstd-unsupported-runtime') {
    onZstdUnsupported();
    return undefined;
  }
  if (result.status !== 'ok') return undefined;
  const listed = await lstat(source.path).catch(() => undefined);
  if (!listed || !listed.isFile() || listed.dev !== source.info.dev || listed.ino !== source.info.ino ||
      listed.size !== source.info.size || listed.mtimeMs !== source.info.mtimeMs ||
      relative(source.path, await realpath(source.path)) !== '') return undefined;
  return {
    cursor: cursor(source.info, source.info.size, false),
    completeLines: result.completeLines,
    reset,
    ...usage?.checkpoint(),
  };
}

async function scanFile(source: ManifestFile, request: AnalyticsScanRequest, limits: ScanLimits,
  signal: AbortSignal, readProgress: (bytes: number) => void, onZstdUnsupported: () => void,
  claudeProjects?: ClaudeProjectResolver): Promise<AnalyticsScannedFile | undefined> {
  if (source.relativePath.endsWith('.jsonl.zst')) {
    return scanZstdFile(source, request, signal, readProgress, onZstdUnsupported, claudeProjects);
  }
  const previous = request.previous[source.handle];
  const { resume, usageStart, content, hashing, readStart } = scanOffsets(source.info, previous, !!request.codex?.verifyCopies);
  const reset = !!previous && !resume;
  const discardingLine = !!resume?.discardingLine;
  const usage = usageScan(request, source, !!resume, claudeProjects);
  const fingerprint = hashing ? new RolloutFingerprint(content) : undefined;
  const contentCheckpoint = () => fingerprint?.checkpoint(source.info.size) ?? content;
  if (readStart === source.info.size) {
    const identity = contentCheckpoint();
    return { cursor: { ...cursor(source.info, usageStart, discardingLine), ...(identity && { content: identity }) }, completeLines: 0, reset,
      ...usage?.checkpoint() };
  }
  try {
    const { file, info } = await openRegularFile(source.path);
    try {
      if (info.dev !== source.info.dev || info.ino !== source.info.ino || info.size < source.info.size ||
          (info.size === source.info.size && info.mtimeMs !== source.info.mtimeMs) ||
          relative(source.path, await realpath(source.path)) !== '') return undefined;

      const allowedBytes = Math.max(0, Math.min(limits.bytes, source.info.size - readStart));
      const buffer = Buffer.alloc(Math.min(chunkBytes, allowedBytes));
      const end = readStart + allowedBytes;
      const line = usage && new BoundedUsageLine(segment => usage.accept(segment), discardingLine);
      let position = readStart;
      let checkpoint = usageStart;
      let completeLines = 0;
      const needsRecords = () => usage?.needsRecords(limits.records) ?? limits.records > 0;
      while (position < end && needsRecords()) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - position), position);
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        fingerprint?.accept(chunk, position);
        let lineStart = Math.max(0, usageStart - position);
        let newline = chunk.indexOf(10, lineStart);
        while (newline >= 0) {
          checkpoint = position + newline + 1;
          completeLines++;
          line?.accept(chunk.subarray(lineStart, newline), true);
          lineStart = newline + 1;
          if (!needsRecords()) break;
          newline = chunk.indexOf(10, lineStart);
        }
        if (line && needsRecords() && lineStart < bytesRead) {
          line.accept(chunk.subarray(lineStart), false);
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
      const skipping = line?.discardingLine ?? false;
      const identity = contentCheckpoint();
      return { cursor: { ...cursor(source.info, skipping ? Math.max(position, checkpoint) : checkpoint, skipping),
        ...(identity && { content: identity }) }, completeLines, reset,
        ...usage?.checkpoint() };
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
  if ((request.antigravity !== undefined && (request.antigravity !== true || request.codex || request.claude)) ||
      (request.codex?.projectNamespace !== undefined && !handlePattern.test(request.codex.projectNamespace)) ||
      (request.claude && (request.codex || !handlePattern.test(request.claude.identityNamespace) ||
      (request.claude.analyzeContent !== undefined && request.claude.analyzeContent !== true)))) {
    throw new RuntimeError('Invalid analytics decoder configuration.');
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
  const manifest = await listSources(canonicalRoot, request.files, Boolean(request.codex), signal);
  const projectNamespace = request.claude?.identityNamespace ?? request.codex?.projectNamespace;
  const projects = projectNamespace ? new ClaudeProjectResolver(projectNamespace) : undefined;
  const files: Record<string, AnalyticsScannedFile> = {};
  let filesCompleted = 0;
  let bytesRead = 0;
  let lastReport = -Infinity;
  let budgetExhausted = false;
  let zstdUnsupported: boolean = false;
  let remainingRecords = maxDecodedRecords;
  const progress = (state: IndexingProgress['state']) => {
    const now = performance.now();
    if (state === 'indexing' && now - lastReport < 250) return;
    lastReport = now;
    onProgress({ state, filesCompleted, filesTotal: manifest.length, bytesRead });
  };
  progress('indexing');
  for (const source of manifest) {
    signal.throwIfAborted();
    const available = Math.max(0, cap - bytesRead);
    const previous = request.previous[source.handle];
    const isZst = source.relativePath.endsWith('.jsonl.zst');
    const { readStart: start } = scanOffsets(source.info, previous, !!request.codex?.verifyCopies);
    const remainingFileBytes = isZst
      ? (canResume(source.info, previous) && previous.byteOffset === source.info.size ? 0 : source.info.size)
      : Math.max(0, source.info.size - start);
    if (remainingFileBytes > available && !(isZst && bytesRead === 0)) budgetExhausted = true;
    if ((available <= 0 || remainingRecords <= 0) && remainingFileBytes > 0) {
      budgetExhausted = true;
      continue;
    }
    if (isZst && remainingFileBytes > available && bytesRead > 0) {
      budgetExhausted = true;
      continue;
    }
    const scanned = await scanFile(source, request, { bytes: available, records: remainingRecords }, signal, bytes => {
      bytesRead += bytes;
      progress('indexing');
    }, () => { zstdUnsupported = true; }, projects);
    if (scanned) {
      files[source.handle] = scanned;
      const decodedCount = (scanned.codex?.records.length ?? 0) + (scanned.claude?.records.length ?? 0) +
        (scanned.claude?.inputs?.length ?? 0) + (scanned.antigravity?.length ?? 0);
      remainingRecords = Math.max(0, remainingRecords - decodedCount);
      if (scanned.cursor.byteOffset < source.info.size && remainingRecords <= 0) budgetExhausted = true;
    }
    filesCompleted++;
    progress('indexing');
  }
  signal.throwIfAborted();
  progress('complete');
  const result: AnalyticsScanResult = { files, bytesRead, budgetExhausted };
  if (zstdUnsupported) result.zstdUnsupported = true;
  return result;
}
