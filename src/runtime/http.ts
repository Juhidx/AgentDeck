import { RuntimeError } from './files';

export const providerResponseLimit = 256 * 1024;
export const providerRequestTimeoutMs = 5000;

export interface ReadHttpOptions {
  signal?: AbortSignal;
  throwOnLimit?: boolean;
  limitMessage?: string;
}

export async function readHttpBuffer(
  response: Pick<Response, 'body'> & { headers?: Pick<Headers, 'get'> },
  maxBytes = providerResponseLimit,
  options: ReadHttpOptions = {},
): Promise<Buffer | undefined> {
  const contentLength = Number(response.headers?.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    if (options.throwOnLimit) throw new RuntimeError(options.limitMessage ?? 'HTTP response exceeded maximum size.');
    return undefined;
  }
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      options.signal?.throwIfAborted();
      const result = (await reader.read()) as { done: boolean; value?: unknown };
      if (result.done) return Buffer.concat(chunks, bytes);
      const chunk = result.value;
      if (chunk === undefined) continue;
      if (!(chunk instanceof Uint8Array)) {
        if (options.throwOnLimit) throw new RuntimeError('Invalid HTTP response stream.');
        return undefined;
      }
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        if (options.throwOnLimit) throw new RuntimeError(options.limitMessage ?? 'HTTP response exceeded maximum size.');
        return undefined;
      }
      chunks.push(chunk);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export async function readHttpText(
  response: Pick<Response, 'body'> & { headers?: Pick<Headers, 'get'> },
  maxBytes = providerResponseLimit,
  options: ReadHttpOptions = {},
): Promise<string | undefined> {
  const buffer = await readHttpBuffer(response, maxBytes, options);
  return buffer?.toString('utf8');
}

export async function readHttpJson(
  response: Pick<Response, 'body'> & { headers?: Pick<Headers, 'get'> },
  maxBytes = providerResponseLimit,
  options: ReadHttpOptions = {},
): Promise<unknown> {
  const body = await readHttpText(response, maxBytes, options);
  if (body !== undefined) return JSON.parse(body);
}

export function retryAfterDelay(header: string | null | undefined, now: number): number | undefined {
  const value = header?.trim() ?? '';
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  if (Number.isFinite(delay)) return delay;
}
