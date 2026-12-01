import { randomBytes } from 'node:crypto';
import { lstat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { AccountBackupSummary, MultiAccountProvider } from '../../shared/accounts';
import { errorCode, localDirectory, RuntimeError, writeAtomically } from '../files';
import { credentialFileLimit } from './credentials';
import { accountDirectory, readAccountFile } from './private-files';

const backupLimit = 10;
const backupIdFormat = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[a-f\d]{12}$/;

export class CredentialBackupStore {
  private readonly directory: string;

  constructor(
    private readonly home: string,
    private readonly provider: MultiAccountProvider,
    private readonly warn: (message: string) => void,
    private readonly clock: () => number,
  ) {
    this.directory = join(home, 'accounts', provider, 'backups');
  }

  async list(): Promise<AccountBackupSummary[]> {
    return (await this.entries()).map(({ summary }) => summary);
  }

  async read(id: string): Promise<Buffer> {
    if (!describeBackup(id)) throw new RuntimeError('Invalid account backup ID.');
    const exists = await accountDirectory(this.home, ['accounts', this.provider, 'backups']);
    const content = exists ? await readAccountFile(this.path(id), credentialFileLimit, true) : undefined;
    if (!content) throw new RuntimeError('No account backup matches that ID.');
    return content;
  }

  // Retention runs after the caller settles the operation that created this backup.
  async create(content: Buffer): Promise<AccountBackupSummary> {
    await accountDirectory(this.home, ['accounts', this.provider, 'backups'], true);
    const createdAt = new Date(Math.floor(this.clock() / 1000) * 1000).toISOString();
    const timestamp = createdAt.replace(/[-:]|\.\d{3}/g, '');
    const backupId = `${timestamp}-${randomBytes(6).toString('hex')}`;
    await writeAtomically(this.path(backupId), content, { createOnly: true });
    return { backupId, createdAt };
  }

  async retain(protectedIds: readonly string[] = []): Promise<void> {
    try {
      const entries = await this.entries();
      const keep = new Set(entries.filter(({ summary }) => protectedIds.includes(summary.backupId)).map(({ summary }) => summary.backupId));
      for (const { summary } of entries) {
        if (keep.size < backupLimit) keep.add(summary.backupId);
      }
      for (const { summary } of entries) {
        if (keep.has(summary.backupId)) continue;
        await unlink(this.path(summary.backupId)).catch(error => {
          if (errorCode(error) !== 'ENOENT') throw error;
        });
      }
    } catch {
      this.warn('Older account backups could not be pruned.');
    }
  }

  private async entries(): Promise<Array<{ summary: AccountBackupSummary; modified: number }>> {
    if (!(await accountDirectory(this.home, ['accounts', this.provider, 'backups']))) return [];
    const results: Array<{ summary: AccountBackupSummary; modified: number }> = [];
    for (const entry of await localDirectory(this.directory)) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const summary = describeBackup(entry.name.slice(0, -5));
      if (!summary) continue;
      const info = await lstat(join(this.directory, entry.name)).catch(error => {
        if (errorCode(error) !== 'ENOENT') throw error;
      });
      if (info?.isFile()) results.push({ summary, modified: info.mtimeMs });
    }
    return results.sort((a, b) => b.summary.createdAt.localeCompare(a.summary.createdAt) ||
      b.modified - a.modified || b.summary.backupId.localeCompare(a.summary.backupId));
  }

  private path(id: string): string {
    return join(this.directory, `${id}.json`);
  }
}

export function isAccountBackupId(value: unknown): value is string {
  return typeof value === 'string' && describeBackup(value) !== undefined;
}

function describeBackup(backupId: string): AccountBackupSummary | undefined {
  const parts = backupIdFormat.exec(backupId);
  if (!parts) return;
  const [, year, month, day, hour, minute, second] = parts;
  const createdAt = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
  const millis = Date.parse(createdAt);
  if (Number.isFinite(millis) && new Date(millis).toISOString() === createdAt) return { backupId, createdAt };
}
