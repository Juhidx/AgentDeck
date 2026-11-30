export async function readStdinJson(maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  if (process.stdin.isTTY) return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) return;
    chunks.push(bytes);
  }
  if (size > 0) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
