import { randomUUID } from 'node:crypto';
import { lstat, mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicTempName, sweepStaleArtifacts } from './artifact-cleanup';
import {
  errorCode, errorCodeSuffix, FileSnapshot, fingerprint, hash, json, localDirectory, object,
  readBoundedFile, readSnapshot, RuntimeError, writeAtomically,
} from './files';
import { withFileLock } from './locks';

interface ConfigUpdate<T> {
  result: T;
  content?: string | Buffer;
}

const backupIdFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const retainedBackups = 25;
const maxBackupBytes = 16 * 1024 * 1024;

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
      const backupContent = json({
        path,
        before: before.content?.toString('base64') ?? null,
        mode: before.mode,
        after: hash(content),
      });
      if (Buffer.byteLength(backupContent) > maxBackupBytes) {
        throw new RuntimeError(`${this.configKind} config exceeds the supported backup size.`);
      }
      await mkdir(directory, { recursive: true, mode: 0o700 });
      // Configs can have different write locks but share the same backup directory.
      // Serialize backup publication and retention so pruning cannot race another update.
      return withFileLock(join(directory, '.retention.lock'), async () => {
        await writeAtomically(join(directory, `${backup}.json`), backupContent, { createOnly: true });

        try {
          await this.replaceConfig(path, before, content, before.mode);
        } catch (error) {
          // Keep the backup for inspection if publishing fails.
          const detail = error instanceof RuntimeError ? ` ${error.message}` : '';
          throw new RuntimeError(`${this.configKind} config could not be updated${errorCodeSuffix(error)}. Backup ${backup}.${detail}`);
        } finally {
          await this.pruneBackups(directory, backup).catch(() => undefined);
          await sweepStaleArtifacts(directory, atomicTempName, 'file').catch(() => undefined);
        }
        return { result, backup };
      }, { waitMs: 2000, verifyOwnerIdentity: true });
    }, { retries: 5 });
  }

  validateBackupId(id: string): void {
    if (!backupIdFormat.test(id)) {
      throw new RuntimeError(`Invalid ${this.configKind.toLowerCase()} backup ID.`);
    }
  }

  async rollback(path: string, id: string): Promise<void> {
    this.validateBackupId(id);
    const mismatch = () => new RuntimeError(`${this.configKind} backup does not match the selected config.`);
    const { bytes } = await readBoundedFile(join(this.backupDirectory(), `${id}.json`),
      { maxBytes: maxBackupBytes, whole: true, stable: true }).catch(error => {
      if (errorCode(error) === 'ENOENT') throw new RuntimeError(`${this.configKind} backup was not found. Only the latest ${retainedBackups} are retained.`);
      if (error instanceof RuntimeError) throw mismatch();
      throw error;
    });
    let record: ReturnType<typeof object>;
    try {
      record = object(JSON.parse(bytes.toString('utf8')));
    } catch (error) {
      if (error instanceof SyntaxError) throw mismatch();
      throw error;
    }
    if (record?.path !== path || (record.before !== null && typeof record.before !== 'string') ||
        typeof record.after !== 'string' || typeof record.mode !== 'number' || !Number.isInteger(record.mode) ||
        record.mode < 0 || record.mode > 0o777) {
      throw mismatch();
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

  private async pruneBackups(directory: string, newest: string): Promise<void> {
    if (!(await lstat(directory)).isDirectory()) return;
    const backups: Array<{ path: string; createdAt: number }> = [];
    for (const entry of await localDirectory(directory)) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const id = entry.name.slice(0, -5);
      if (id === newest || !backupIdFormat.test(id)) continue;
      const path = join(directory, entry.name);
      const info = await lstat(path).catch(() => undefined);
      if (info?.isFile()) backups.push({ path, createdAt: info.mtimeMs });
    }
    backups.sort((left, right) => right.createdAt - left.createdAt || left.path.localeCompare(right.path));
    for (const { path } of backups.slice(retainedBackups - 1)) {
      await unlink(path).catch(() => undefined);
    }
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
