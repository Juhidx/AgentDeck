import { lstat, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { localDirectory } from './files';

export const recursiveCleanup = { recursive: true, force: true, maxRetries: 4, retryDelay: 50 } as const;
export const atomicTempName = /^\.agentdeck-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\.tmp$/;
const staleArtifactAgeMs = 24 * 60 * 60 * 1000;

/** Call from maintenance for an AgentDeck-owned directory. Leave recent work and links alone. */
export async function sweepStaleArtifacts(directory: string, name: RegExp, kind: 'file' | 'directory'): Promise<void> {
  if (!(await lstat(directory).catch(() => undefined))?.isDirectory()) return;
  const cutoff = Date.now() - staleArtifactAgeMs;
  for (const entry of await localDirectory(directory)) {
    if (!name.test(entry.name) || (kind === 'file' ? !entry.isFile() : !entry.isDirectory())) continue;
    const path = join(directory, entry.name);
    const info = await lstat(path).catch(() => undefined);
    if (!info || info.mtimeMs >= cutoff ||
        (kind === 'file' ? !info.isFile() : !info.isDirectory())) continue;
    // Files can disappear during cleanup; a transient lock can be retried on the next maintenance pass.
    await (kind === 'file' ? unlink(path) : rm(path, recursiveCleanup)).catch(() => undefined);
  }
}
