import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  errorCodeSuffix, FileSnapshot, fingerprint, hash, json, object, readSnapshot, RuntimeError, writeAtomically,
} from './files';
import { withFileLock } from './locks';

interface ConfigUpdate<T> {
  result: T;
  content?: string | Buffer;
}

/** Publishes a planned config revision under a lock and preserves the previous bytes for rollback. */
export class ConfigFileMigrator {
  constructor(
    private readonly backupDirectory: () => string,
    private readonly configKind: string,
  ) {}

  async update<T>(
    path: string,
    plan: (before: FileSnapshot) => Promise<ConfigUpdate<T>>,
  ): Promise<{ result: T; backup?: string }> {
    return withFileLock(`${path}.agentdeck.lock`, async () => {
      const before = await readSnapshot(path);
      const { result, content } = await plan(before);
      if (content === undefined) return { result };

      const backup = randomUUID();
      const directory = this.backupDirectory();
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeAtomically(join(directory, `${backup}.json`), json({
        path,
        before: before.content?.toString('base64') ?? null,
        mode: before.mode,
        after: hash(content),
      }), { createOnly: true });

      try {
        await this.replaceConfig(path, before, content, before.mode);
      } catch (error) {
        // Keep the backup for inspection if publishing fails.
        const detail = error instanceof RuntimeError ? ` ${error.message}` : '';
        throw new RuntimeError(`${this.configKind} config could not be updated${errorCodeSuffix(error)}. Backup ${backup}.${detail}`);
      }
      return { result, backup };
    }, { retries: 5 });
  }

  validateBackupId(id: string): void {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) {
      throw new RuntimeError(`Invalid ${this.configKind.toLowerCase()} backup ID.`);
    }
  }

  async rollback(path: string, id: string): Promise<void> {
    this.validateBackupId(id);
    const record = object(JSON.parse(await readFile(join(this.backupDirectory(), `${id}.json`), 'utf8')));
    if (record?.path !== path || (record.before !== null && typeof record.before !== 'string') ||
        typeof record.after !== 'string' || typeof record.mode !== 'number' || !Number.isInteger(record.mode) ||
        record.mode < 0 || record.mode > 0o777) {
      throw new RuntimeError(`${this.configKind} backup does not match the selected config.`);
    }
    const content = record.before === null ? null : Buffer.from(record.before, 'base64');
    const mode = record.mode;
    await withFileLock(`${path}.agentdeck.lock`, async () => {
      const current = await readSnapshot(path);
      if (fingerprint(current) !== record.after) {
        throw new RuntimeError(`${this.configKind} config changed after this backup. Rollback was skipped.`);
      }
      await this.replaceConfig(path, current, content, mode);
    }, { retries: 5 });
  }

  private async replaceConfig(path: string, before: FileSnapshot, content: string | Buffer | null, mode: number): Promise<void> {
    const expected = fingerprint(before);
    const confirm = async () => {
      const current = await readSnapshot(path);
      if (fingerprint(current) !== expected || current.mode !== before.mode) {
        throw new RuntimeError(`Another program changed the ${this.configKind.toLowerCase()} config. Run the preview again.`);
      }
    };
    if (content === null) {
      await confirm();
      await unlink(path);
    } else {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeAtomically(path, content, { mode, createOnly: before.content === null, beforePublish: confirm });
    }
  }
}
