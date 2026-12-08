import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { recursiveCleanup } from './artifact-cleanup';
import { errorCode, FileReplacedError, fileStamp, readBoundedFile, RuntimeError } from './files';
import { object } from '../shared/validation';

const extensionId = 'quota-nexus.quota-nexus';
const historyKey = 'nexus.history.v1';
const storageLimit = 64 * 1024 * 1024;
const mementoLimit = 4 * 1024 * 1024;
export const quotaNexusSnapshotName = /^\.quota-nexus-import-[a-zA-Z0-9]{6}$/;
const selectMemento = 'SELECT CASE WHEN length(CAST(value AS BLOB)) <= ? THEN CAST(value AS TEXT) END AS value ' +
  'FROM ItemTable WHERE key = ? COLLATE NOCASE';

interface NodeSqlite {
  DatabaseSync: new (path: string, options: { readOnly: boolean }) => {
    prepare(sql: string): { get(...args: (string | number)[]): unknown };
    close(): void;
  };
}

interface EditorSqlite {
  OPEN_READONLY: number;
  Database: new (path: string, mode: number, done: (error: Error | null) => void) => {
    get(sql: string, args: (string | number)[], done: (error: Error | null, row?: unknown) => void): void;
    close(done: (error: Error | null) => void): void;
  };
}

export class UnreadableQuotaNexusSource extends RuntimeError {}

export async function readQuotaNexusHistory(database: string, editorRoot: string, scratchRoot: string): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await readHistorySnapshot(database, editorRoot, scratchRoot);
    } catch (error) {
      const code = errorCode(error);
      if (attempt === 2 || !(error instanceof FileReplacedError || code === 'EBUSY' || code === 'SQLITE_BUSY')) throw error;
      await delay(50 * (attempt + 1));
    }
  }
}

async function readHistorySnapshot(database: string, editorRoot: string, scratchRoot: string): Promise<unknown> {
  const wal = `${database}-wal`;
  const [stamp, walStamp] = await Promise.all([fileStamp(database), fileStamp(wal)]);
  if (!stamp) return;
  const [main, journal] = await Promise.all([readSourceFile(database), walStamp ? readSourceFile(wal) : undefined]);
  const [after, walAfter] = await Promise.all([fileStamp(database), fileStamp(wal)]);
  if (stamp !== after || walStamp !== walAfter) throw new FileReplacedError('Editor storage changed during migration.');

  // Open the copy so SQLite can rebuild its shared-memory index without touching the source profile.
  await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  if (!(await lstat(scratchRoot)).isDirectory()) throw new Error('Migration storage is unavailable.');
  const directory = await mkdtemp(join(scratchRoot, '.quota-nexus-import-'));
  try {
    const snapshot = join(directory, 'state.vscdb');
    await writeFile(snapshot, main.bytes, { mode: 0o600 });
    if (journal) await writeFile(`${snapshot}-wal`, journal.bytes, { mode: 0o600 });
    const row = await readMementoRow(snapshot, editorRoot).catch((error: unknown) => {
      const code = errorCode(error);
      const sqliteCode = error instanceof Error && 'errcode' in error ? error.errcode : undefined;
      if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB' || sqliteCode === 11 || sqliteCode === 26) {
        throw new UnreadableQuotaNexusSource('Editor storage is invalid.');
      }
      if (sqliteCode === 5) throw new FileReplacedError('Editor storage is busy.');
      throw error;
    });
    if (!row) return;
    const value = object(row)?.value;
    if (typeof value !== 'string') throw new UnreadableQuotaNexusSource('Quota Nexus state exceeds the size limit or is unreadable.');
    let memento: Record<string, unknown> | undefined;
    try {
      memento = object(JSON.parse(value));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const history = memento?.[historyKey];
    if (!memento || (history !== null && history !== undefined && !object(history))) {
      throw new UnreadableQuotaNexusSource('Quota Nexus state is invalid.');
    }
    return history;
  } finally {
    await rm(directory, recursiveCleanup).catch(() => undefined);
  }
}

async function readSourceFile(path: string) {
  try {
    return await readBoundedFile(path, { maxBytes: storageLimit, stable: true, validate: info => {
      if (info.size > storageLimit) throw new UnreadableQuotaNexusSource('Editor storage exceeds the migration size limit.');
    } });
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') throw new FileReplacedError('Editor storage changed during migration.');
    if (code === 'EACCES' || code === 'EISDIR' || (error instanceof RuntimeError && error.message === 'Expected a regular file.')) {
      throw new UnreadableQuotaNexusSource('Editor storage is unreadable.');
    }
    throw error;
  }
}

async function readMementoRow(path: string, editorRoot: string): Promise<unknown> {
  const native = process.getBuiltinModule?.('node:sqlite') as NodeSqlite | undefined;
  if (native) {
    const db = new native.DatabaseSync(path, { readOnly: true });
    try {
      return db.prepare(selectMemento).get(mementoLimit, extensionId);
    } finally {
      db.close();
    }
  }

  // VS Code releases based on Node 20 ship their own SQLite binding.
  const editorRequire = createRequire(join(editorRoot, 'package.json'));
  let editorSqlite: EditorSqlite;
  try {
    editorSqlite = editorRequire('@vscode/sqlite3') as EditorSqlite;
  } catch {
    editorSqlite = editorRequire(join(editorRoot, 'node_modules.asar', '@vscode', 'sqlite3')) as EditorSqlite;
  }
  const db = await new Promise<InstanceType<EditorSqlite['Database']>>((resolve, reject) => {
    const connection = new editorSqlite.Database(path, editorSqlite.OPEN_READONLY, error => {
      if (error) reject(error);
      else resolve(connection);
    });
  });
  try {
    return await new Promise<unknown>((resolve, reject) => db.get(selectMemento, [mementoLimit, extensionId], (error, row) => {
      if (error) reject(error);
      else resolve(row);
    }));
  } finally {
    await new Promise<void>((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
  }
}
