import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileStamp, readBoundedFile } from './files';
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

export async function readQuotaNexusHistory(database: string, editorRoot: string, scratchRoot: string): Promise<unknown> {
  const wal = `${database}-wal`;
  const [stamp, walStamp] = await Promise.all([fileStamp(database), fileStamp(wal)]);
  if (!stamp) return;
  const options = { maxBytes: storageLimit, whole: true, stable: true };
  const [main, journal] = await Promise.all([readBoundedFile(database, options),
    walStamp ? readBoundedFile(wal, options) : undefined]);
  const [after, walAfter] = await Promise.all([fileStamp(database), fileStamp(wal)]);
  if (stamp !== after || walStamp !== walAfter) throw new Error('Editor storage changed during migration.');

  // Open the copy so SQLite can rebuild its shared-memory index without touching the source profile.
  await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  if (!(await lstat(scratchRoot)).isDirectory()) throw new Error('Migration storage is unavailable.');
  const directory = await mkdtemp(join(scratchRoot, '.quota-nexus-import-'));
  try {
    const snapshot = join(directory, 'state.vscdb');
    await writeFile(snapshot, main.bytes, { mode: 0o600 });
    if (journal) await writeFile(`${snapshot}-wal`, journal.bytes, { mode: 0o600 });
    const row = await readMementoRow(snapshot, editorRoot);
    if (!row) return;
    const value = object(row)?.value;
    if (typeof value !== 'string') throw new Error('Quota Nexus state exceeds the size limit or is unreadable.');
    const memento = object(JSON.parse(value));
    if (!memento) throw new Error('Quota Nexus state is invalid.');
    return memento[historyKey];
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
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
