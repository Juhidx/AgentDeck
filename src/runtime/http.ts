export const providerResponseLimit = 256 * 1024;
export const providerRequestTimeoutMs = 5000;

export async function readHttpText(response: Response, maxBytes = providerResponseLimit): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const result = (await reader.read()) as { done: boolean; value?: Uint8Array };
      if (result.done) return Buffer.concat(chunks, bytes).toString('utf8');
      const chunk = result.value;
      if (!chunk) continue;
      bytes += chunk.byteLength;
      if (bytes > maxBytes) return;
      chunks.push(chunk);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export async function readHttpJson(response: Response): Promise<unknown> {
  const body = await readHttpText(response);
  if (body !== undefined) return JSON.parse(body);
}

export function retryAfterDelay(header: string | null | undefined, now: number): number | undefined {
  const value = header?.trim() ?? '';
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  if (Number.isFinite(delay)) return delay;
}
