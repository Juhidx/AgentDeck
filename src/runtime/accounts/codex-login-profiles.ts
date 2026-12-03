import { join } from 'node:path';
import { sweepStaleArtifacts } from '../artifact-cleanup';
import { withFileLock } from '../locks';
import { accountDirectory } from './private-files';

export function withCodexLoginLock<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  return withFileLock(join(directory, 'login.lock'), operation, { verifyOwnerIdentity: true, sweepStaging: true });
}

export function sweepCodexLoginProfiles(directory: string): Promise<void> {
  // Keep recent profiles in case a Codex child outlived its AgentDeck process.
  return sweepStaleArtifacts(directory, /^\.codex-login-[a-zA-Z0-9]{6}$/, 'directory');
}

export async function maintainCodexLoginProfiles(home: string): Promise<void> {
  try {
    if (!(await accountDirectory(home, ['accounts', 'codex']))) return;
    const directory = join(home, 'accounts', 'codex');
    await withCodexLoginLock(directory, () => sweepCodexLoginProfiles(directory));
  } catch {
    // Maintenance can defer while a sign-in holds the lock or the vault is inaccessible.
  }
}
