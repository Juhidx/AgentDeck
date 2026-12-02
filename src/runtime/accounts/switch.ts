import { mkdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { errorCode, hash, json, object, RuntimeError, writeAtomically } from '../files';
import { CredentialBackupStore, isAccountBackupId } from './backup-store';
import { credentialFileLimit } from './credentials';
import { readAccountFile } from './private-files';

const switchFile = 'switch.pending.json';

interface PendingSwitch {
  schemaVersion: 1;
  accountId: string | null;
  profileHash: string;
  before: string | null;
  after: string;
  previousBackupId?: string;
  sourceBackupId?: string;
  lockUntil?: string;
}

interface CredentialReplacement {
  path: string;
  accountId: string | null;
  before: Buffer | undefined;
  target: Buffer;
  commit: () => Promise<void>;
  sourceBackupId?: string;
  lockUntil?: string | undefined;
  beforePublish?: () => void;
}

export class CredentialSwitch {
  private readonly pendingPath: string;

  constructor(
    directory: string,
    private readonly backups: CredentialBackupStore,
    private readonly warn: (message: string) => void,
  ) {
    this.pendingPath = join(directory, switchFile);
  }

  async requireSettled(): Promise<void> {
    if (await this.pending()) throw new RuntimeError('A previous switch is pending. Retry the switch or restore to settle the account vault.');
  }

  // Both operations run under the provider vault's write lock.
  async recover(path: string, commit: (accountId: string | null, content: Buffer, lockUntil?: string) => Promise<void>): Promise<void> {
    const pending = await this.pending();
    if (!pending) return;
    if (pending.profileHash !== profileHash(path)) {
      throw new RuntimeError('A previous switch is pending for a different configured provider profile.');
    }
    const active = await this.current(path);
    const observed = active ? hash(active) : null;
    const published = active !== undefined && observed === pending.after;
    if (published) {
      await this.assertCurrent(path, active);
      await commit(pending.accountId, active, pending.lockUntil);
    } else if (observed !== pending.before) {
      this.warn('The provider sign-in changed after an interrupted switch. Its backup was kept.');
    }
    await this.retainBackups(pending, published);
    await this.clearPending();
  }

  current(path: string): Promise<Buffer | undefined> {
    return readAccountFile(path, credentialFileLimit);
  }

  async swap({ path, accountId, before, target, commit, sourceBackupId, lockUntil,
    beforePublish }: CredentialReplacement): Promise<string | undefined> {
    if (!before) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const previousBackupId = before ? (await this.backups.create(before)).backupId : undefined;
    const pending: PendingSwitch = {
      schemaVersion: 1, accountId, profileHash: profileHash(path), before: before ? hash(before) : null, after: hash(target),
      ...(previousBackupId && { previousBackupId }), ...(sourceBackupId && { sourceBackupId }),
      ...(lockUntil && { lockUntil }),
    };
    let completed = false;
    try {
      await this.replace(path, before, target, pending, commit, beforePublish);
      completed = true;
      return previousBackupId;
    } finally {
      await this.retainBackups(pending, completed);
      if (completed) await this.clearPending();
    }
  }

  private async replace(path: string, before: Buffer | undefined, target: Buffer, pending: PendingSwitch,
    commit: () => Promise<void>, beforePublish?: () => void): Promise<void> {
    await writeAtomically(this.pendingPath, json(pending), { createOnly: true });
    try {
      await writeAtomically(path, target, { createOnly: !before, beforePublish: async () => {
        await this.assertCurrent(path, before);
        beforePublish?.();
      } });
    } catch (error) {
      await this.clearPending();
      throw error;
    }
    try {
      await this.assertCurrent(path, target);
      await commit();
    } catch (error) {
      try {
        await this.rollBack(path, before, target);
      } catch {
        throw new RuntimeError('Account metadata could not be updated and rollback could not finish. The switch can be retried.');
      }
      await this.clearPending();
      throw error;
    }
  }

  private async rollBack(path: string, before: Buffer | undefined, target: Buffer): Promise<void> {
    if (before) {
      await writeAtomically(path, before, { beforePublish: () => this.assertCurrent(path, target) });
    } else {
      await this.assertCurrent(path, target);
      await unlink(path);
    }
  }

  private async assertCurrent(path: string, expected: Buffer | undefined): Promise<void> {
    const now = await this.current(path);
    if (expected ? !now?.equals(expected) : now !== undefined) {
      throw new RuntimeError('The provider sign-in changed during the switch. Try again with the current profile.');
    }
  }

  private async retainBackups(pending: PendingSwitch, completed: boolean): Promise<void> {
    if (!pending.previousBackupId) return;
    const keep = [pending.previousBackupId];
    if (!completed && pending.sourceBackupId) keep.push(pending.sourceBackupId);
    await this.backups.retain(keep);
  }

  private async pending(): Promise<PendingSwitch | undefined> {
    const bytes = await readAccountFile(this.pendingPath, 4096, true);
    if (!bytes) return;
    let value: Record<string, unknown> | undefined;
    try {
      value = object(JSON.parse(bytes.toString('utf8')));
    } catch {
      // Preserve the damaged recovery record for inspection.
    }
    if (value?.schemaVersion !== 1 ||
        (value.accountId !== null && (typeof value.accountId !== 'string' || !/^acct_[a-z\d_-]{1,90}$/.test(value.accountId))) ||
        !digest(value.profileHash) || !digest(value.after) || (value.before !== null && !digest(value.before)) ||
        (value.previousBackupId !== undefined && !isAccountBackupId(value.previousBackupId)) ||
        (value.sourceBackupId !== undefined && !isAccountBackupId(value.sourceBackupId)) ||
        (value.lockUntil !== undefined && (typeof value.lockUntil !== 'string' || !Number.isFinite(Date.parse(value.lockUntil))))) {
      throw new RuntimeError('The pending account switch record is damaged.');
    }
    return {
      schemaVersion: 1, accountId: value.accountId, profileHash: value.profileHash, before: value.before, after: value.after,
      ...(value.previousBackupId && { previousBackupId: value.previousBackupId }),
      ...(value.sourceBackupId && { sourceBackupId: value.sourceBackupId }),
      ...(value.lockUntil && { lockUntil: value.lockUntil }),
    };
  }

  private async clearPending(): Promise<void> {
    await unlink(this.pendingPath).catch(error => {
      if (errorCode(error) !== 'ENOENT') this.warn('The account switch recovery record could not be removed.');
    });
  }
}

function digest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d]{64}$/.test(value);
}

function profileHash(path: string): string {
  const absolute = resolve(path);
  return hash(process.platform === 'win32' ? absolute.toLowerCase() : absolute);
}
