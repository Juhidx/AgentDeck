import { randomBytes } from 'node:crypto';
import { lstat, mkdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { MultiAccountProvider } from '../../shared/accounts';
import { errorCode, hash, json, localDirectory, object, RuntimeError, writeAtomically } from '../files';
import { credentialFileLimit } from './credentials';
import { accountDirectory, readAccountFile } from './private-files';

const backupLimit = 10;
const backupName = /^\d{8}T\d{6}Z-[a-f\d]{12}\.json$/;
const switchFile = 'switch.pending.json';

interface PendingSwitch {
  schemaVersion: 1;
  accountId: string;
  profileHash: string;
  before: string | null;
  after: string;
}

export class CredentialSwitch {
  private readonly pendingPath: string;

  constructor(
    private readonly home: string,
    private readonly provider: MultiAccountProvider,
    private readonly directory: string,
    private readonly warn: (message: string) => void,
    private readonly clock: () => number,
  ) {
    this.pendingPath = join(directory, switchFile);
  }

  async requireSettled(): Promise<void> {
    if (await this.pending()) throw new RuntimeError('A previous switch is pending. Run the account switch again before importing.');
  }

  // Both operations run under the provider vault's write lock.
  async recover(path: string, commit: (accountId: string, content: Buffer) => Promise<void>): Promise<void> {
    const pending = await this.pending();
    if (!pending) return;
    if (pending.profileHash !== profileHash(path)) {
      throw new RuntimeError('A previous switch is pending for a different configured provider profile.');
    }
    const active = await this.current(path);
    const observed = active ? hash(active) : null;
    if (active && observed === pending.after) {
      await this.assertCurrent(path, active);
      await commit(pending.accountId, active);
    } else if (observed !== pending.before) {
      this.warn('The provider sign-in changed after an interrupted switch. Its backup was kept.');
    }
    await this.clearPending();
  }

  current(path: string): Promise<Buffer | undefined> {
    return readAccountFile(path, credentialFileLimit);
  }

  async swap(path: string, accountId: string, before: Buffer | undefined, target: Buffer, commit: () => Promise<void>): Promise<string | undefined> {
    if (!before) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const backupId = before ? await this.backup(before) : undefined;
    const pending: PendingSwitch = {
      schemaVersion: 1, accountId, profileHash: profileHash(path), before: before ? hash(before) : null, after: hash(target),
    };
    await writeAtomically(this.pendingPath, json(pending), { createOnly: true });

    try {
      await writeAtomically(path, target, { createOnly: !before, beforePublish: () => this.assertCurrent(path, before) });
    } catch (error) {
      await this.clearPending();
      throw error;
    }

    try {
      await this.assertCurrent(path, target);
      await commit();
    } catch (error) {
      try {
        await this.restore(path, before, target);
      } catch {
        throw new RuntimeError('Account metadata could not be updated and rollback could not finish. The switch can be retried.');
      }
      await this.clearPending();
      throw error;
    }
    await this.clearPending();
    return backupId;
  }

  private async restore(path: string, before: Buffer | undefined, target: Buffer): Promise<void> {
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

  private async backup(content: Buffer): Promise<string> {
    await accountDirectory(this.home, ['accounts', this.provider, 'backups'], true);
    const directory = join(this.directory, 'backups');
    const timestamp = new Date(this.clock()).toISOString().replace(/[-:]|\.\d{3}/g, '');
    const backupId = `${timestamp}-${randomBytes(6).toString('hex')}`;
    const file = `${backupId}.json`;
    await writeAtomically(join(directory, file), content, { createOnly: true });
    const candidates = (await localDirectory(directory)).filter(entry => entry.isFile() && entry.name !== file && backupName.test(entry.name));
    const previous: { name: string; modified: number }[] = [];
    for (const entry of candidates) {
      const info = await lstat(join(directory, entry.name)).catch(error => {
        if (errorCode(error) !== 'ENOENT') throw error;
      });
      if (info?.isFile()) previous.push({ name: entry.name, modified: info.mtimeMs });
    }
    previous.sort((a, b) => b.modified - a.modified || b.name.localeCompare(a.name));
    for (const old of previous.slice(backupLimit - 1)) {
      await unlink(join(directory, old.name)).catch(error => {
        if (errorCode(error) !== 'ENOENT') throw error;
      });
    }
    return backupId;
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
    if (value?.schemaVersion !== 1 || typeof value.accountId !== 'string' || !/^acct_[a-z\d_-]{1,90}$/.test(value.accountId) ||
        !digest(value.profileHash) || !digest(value.after) || (value.before !== null && !digest(value.before))) {
      throw new RuntimeError('The pending account switch record is damaged.');
    }
    return { schemaVersion: 1, accountId: value.accountId, profileHash: value.profileHash, before: value.before, after: value.after };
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
