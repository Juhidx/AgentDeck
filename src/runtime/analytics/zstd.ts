import type { Stats } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { FileReplacedError, openRegularFile } from '../files';

const zstdMagic = 0xFD2FB528;
const maxHeaderBytes = 18;
export const maxZstdCompressedBytes = 2 * 1024 * 1024 * 1024; // 2 GiB
export const maxZstdDecodedBytes = 4 * 1024 * 1024 * 1024;    // 4 GiB
export const maxZstdWindowBytes = 64 * 1024 * 1024;           // 64 MiB

export type ZstdHeaderValidation =
  | { ok: true; frameContentSize: number; windowSize: number; headerBytes: number }
  | { ok: false; reason: string };

export type ZstdStreamResult =
  | { status: 'ok'; completeLines: number; decodedBytes: number }
  | { status: 'zstd-unsupported-runtime'; completeLines: 0; decodedBytes: 0 }
  | { status: 'invalid-header' | 'decode-error'; completeLines: number; decodedBytes: number; reason: string };

type ZstdZlib = typeof zlib & {
  createZstdDecompress?: () => Transform;
};

export function hasNativeZstd(): boolean {
  return typeof (zlib as ZstdZlib).createZstdDecompress === 'function';
}

export function validateZstdHeader(header: Buffer, compressedSize: number): ZstdHeaderValidation {
  if (!Number.isSafeInteger(compressedSize) || compressedSize < 6 || compressedSize > maxZstdCompressedBytes) {
    return { ok: false, reason: 'Compressed Zstd archive size exceeds safety limits.' };
  }
  if (header.length < 6) {
    return { ok: false, reason: 'Truncated Zstd header.' };
  }
  if (header.readUInt32LE(0) !== zstdMagic) {
    return { ok: false, reason: 'Invalid Zstd magic number.' };
  }

  const fhd = header[4]!;
  const fcsFlag = (fhd >> 6) & 0b11;
  const singleSegment = ((fhd >> 5) & 1) === 1;
  const reserved = (fhd >> 3) & 1;
  const dictIdFlag = fhd & 0b11;

  if (reserved !== 0) {
    return { ok: false, reason: 'Unsupported Zstd reserved header bit.' };
  }
  if (dictIdFlag !== 0) {
    return { ok: false, reason: 'Zstd dictionary archives are not permitted.' };
  }
  if (!singleSegment && fcsFlag === 0) {
    return { ok: false, reason: 'Zstd frame must declare an explicit content size.' };
  }

  let offset = 5;
  let windowSize = 0;
  if (!singleSegment) {
    if (header.length <= offset) return { ok: false, reason: 'Missing Zstd window descriptor.' };
    const wd = header[offset++]!;
    const exponent = (wd >> 3) & 0x1F;
    const mantissa = wd & 0x07;
    const windowBase = 2 ** (10 + exponent);
    windowSize = windowBase + Math.floor(windowBase / 8) * mantissa;
    if (windowSize > maxZstdWindowBytes) {
      return { ok: false, reason: 'Zstd window size exceeds 64 MiB ceiling.' };
    }
  }

  let frameContentSize: number;
  if (fcsFlag === 0) {
    if (header.length < offset + 1) return { ok: false, reason: 'Missing 1-byte Zstd frame content size.' };
    frameContentSize = header[offset]!;
    offset += 1;
  } else if (fcsFlag === 1) {
    if (header.length < offset + 2) return { ok: false, reason: 'Missing 2-byte Zstd frame content size.' };
    frameContentSize = header.readUInt16LE(offset) + 256;
    offset += 2;
  } else if (fcsFlag === 2) {
    if (header.length < offset + 4) return { ok: false, reason: 'Missing 4-byte Zstd frame content size.' };
    frameContentSize = header.readUInt32LE(offset);
    offset += 4;
  } else {
    if (header.length < offset + 8) return { ok: false, reason: 'Missing 8-byte Zstd frame content size.' };
    const bigSize = header.readBigUInt64LE(offset);
    offset += 8;
    if (bigSize > BigInt(maxZstdDecodedBytes)) {
      return { ok: false, reason: 'Zstd frame content size exceeds 4 GiB ceiling.' };
    }
    frameContentSize = Number(bigSize);
  }

  if (frameContentSize > maxZstdDecodedBytes) {
    return { ok: false, reason: 'Zstd frame content size exceeds 4 GiB ceiling.' };
  }
  if (singleSegment) {
    windowSize = frameContentSize;
    if (windowSize > maxZstdWindowBytes) {
      return { ok: false, reason: 'Single-segment Zstd frame exceeds 64 MiB window ceiling.' };
    }
  }

  return { ok: true, frameContentSize, windowSize, headerBytes: offset };
}

export async function readZstdHeader(path: string, compressedSize: number): Promise<ZstdHeaderValidation> {
  const { file } = await openRegularFile(path);
  try {
    const buf = Buffer.alloc(Math.min(maxHeaderBytes, Math.max(0, compressedSize)));
    const { bytesRead } = await file.read(buf, 0, buf.length, 0);
    return validateZstdHeader(buf.subarray(0, bytesRead), compressedSize);
  } finally {
    await file.close();
  }
}

export async function streamZstdLines(
  path: string,
  compressedSize: number,
  signal: AbortSignal,
  onSegment: (segment: Buffer, complete: boolean) => void,
  onBytesRead: (bytes: number) => void,
  options: { maxDecodedBytes?: number; createDecompress?: (() => Transform) | null; expectedInfo?: Stats } = {},
): Promise<ZstdStreamResult> {
  const factory = 'createDecompress' in options ? options.createDecompress : (zlib as ZstdZlib).createZstdDecompress;
  if (typeof factory !== 'function') {
    return { status: 'zstd-unsupported-runtime', completeLines: 0, decodedBytes: 0 };
  }

  const { file, info } = await openRegularFile(path);
  let decodedBytes = 0;
  let completeLines = 0;
  try {
    const expected = options.expectedInfo;
    if (expected && (info.dev !== expected.dev || info.ino !== expected.ino ||
        info.size !== expected.size || info.mtimeMs !== expected.mtimeMs)) {
      throw new FileReplacedError('The file changed while being opened.');
    }

    const headerBuf = Buffer.alloc(Math.min(maxHeaderBytes, Math.max(0, compressedSize)));
    const { bytesRead } = await file.read(headerBuf, 0, headerBuf.length, 0);
    const validation = validateZstdHeader(headerBuf.subarray(0, bytesRead), compressedSize);
    if (!validation.ok) {
      return { status: 'invalid-header', completeLines: 0, decodedBytes: 0, reason: validation.reason };
    }

    const maxDecoded = Math.min(validation.frameContentSize, options.maxDecodedBytes ?? maxZstdDecodedBytes);
    const reader = file.createReadStream({ start: 0, autoClose: false, highWaterMark: 64 * 1024 });
    reader.on('data', chunk => {
      onBytesRead(Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk));
    });

    const decompressor = factory();
    const lineSink = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        if (signal.aborted) {
          callback(new Error('Aborted'));
          return;
        }
        decodedBytes += chunk.length;
        if (decodedBytes > maxDecoded) {
          callback(new Error('Zstd decoded byte count exceeded declared frame content size ceiling.'));
          return;
        }
        let lineStart = 0;
        let newline = chunk.indexOf(10, lineStart);
        while (newline >= 0) {
          completeLines++;
          onSegment(chunk.subarray(lineStart, newline), true);
          lineStart = newline + 1;
          newline = chunk.indexOf(10, lineStart);
        }
        if (lineStart < chunk.length) {
          onSegment(chunk.subarray(lineStart), false);
        }
        callback();
      },
    });

    try {
      await pipeline(reader, decompressor, lineSink, { signal });
      const after = await file.stat();
      if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
        throw new FileReplacedError('The file changed while being read.');
      }
      return { status: 'ok', completeLines, decodedBytes };
    } catch (error) {
      if (signal.aborted || error instanceof FileReplacedError) throw error;
      const reason = error instanceof Error ? error.message : 'Zstd decompression failed.';
      return { status: 'decode-error', completeLines, decodedBytes, reason };
    }
  } finally {
    await file.close();
  }
}
