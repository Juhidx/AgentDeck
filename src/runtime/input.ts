export async function readStdinJson(maxBytes = 4 * 1024 * 1024, timeoutMs = 1500): Promise<unknown> {
  const input = process.stdin;
  if (input.isTTY || input.readableEnded || input.destroyed) return;
  const content = await new Promise<Buffer | undefined>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(abort, timeoutMs);
    input.on('data', onData).once('end', onEnd).once('error', onError).once('close', abort);

    function cleanup(): void {
      clearTimeout(timer);
      input.off('data', onData).off('end', onEnd).off('error', onError).off('close', abort);
    }
    function abort(): void {
      cleanup();
      input.destroy();
      resolve(undefined);
    }
    function onData(chunk: Buffer | string): void {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > maxBytes) abort();
      else chunks.push(bytes);
    }
    function onEnd(): void {
      cleanup();
      resolve(size ? Buffer.concat(chunks, size) : undefined);
    }
    function onError(error: Error): void {
      cleanup();
      reject(error);
    }
  });
  if (content) return JSON.parse(content.toString('utf8'));
}
