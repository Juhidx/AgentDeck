import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { recursiveCleanup, sweepStaleArtifacts } from '../artifact-cleanup';
import { errorCode, hash, json, object, readBoundedFile, renameWithRetry, RuntimeError, unlinkWithRetry, writeAtomically } from '../files';
import { fileRecord, readScopedFile, sameFingerprint, scopedTarget, stageDigestPattern,
  type StageFingerprint, type StagedFile } from './stage-files';
import { jobDirectory } from './workspace-paths';

export interface StageChange {
  index: number;
  next: StageFingerprint;
}

interface Journal {
  version: 1;
  scopeHash: string;
  state: 'applying' | 'applied' | 'rolled_back';
  started: number;
  changes: StageChange[];
}

const transactionName = 'transaction';
const journalName = 'journal.json';
const transientTransaction = /^\.(?:transaction-[a-zA-Z0-9]{6}|rolled-back-[a-f0-9]{16})$/;

export function stageReviewRevision(files: readonly StagedFile[], changes: readonly StageChange[]): string {
  return hash(json([files, changes]));
}

/** Call while holding the project claims lock and the verified worker's runner lock. */
export async function applyStageTransaction(root: string, directory: string, staged: string, files: StagedFile[],
  deleteFiles: readonly string[], reviewRevision?: string) {
  const previous = await readStageJournal(directory, files);
  if (previous?.state === 'applied') return { status: 'applied', already_applied: true };
  if (previous?.state === 'applying') return { status: 'blocked', reason: 'recovery_required' };
  const transaction = join(directory, transactionName);
  if (previous?.state === 'rolled_back') {
    const retired = `.rolled-back-${randomBytes(8).toString('hex')}`;
    await renameWithRetry(transaction, join(directory, retired));
    await discardTransaction(directory, retired).catch(() => undefined);
  }
  await sweepStaleArtifacts(directory, transientTransaction, 'directory');

  const pending = await mkdtemp(join(directory, '.transaction-'));
  let published = false;
  try {
    const deletes = new Set(deleteFiles);
    const changes: StageChange[] = [];
    for (const [index, baseline] of files.entries()) {
      const { path } = baseline;
      const original = await readScopedFile(root, path);
      if (!sameFingerprint(fileRecord(path, original), baseline)) return { status: 'drift_blocked', path };
      const changed = await readScopedFile(staged, path, { requireSingleLink: true });
      const next = fileRecord(path, changed);
      const deletion = !!original && !changed;
      if (deletes.has(path) !== deletion) return { status: 'blocked', reason: 'deletion_review_required', path };
      if (sameFingerprint(next, baseline)) continue;
      // Creating a file is atomic. Creating a directory tree requires its own rollback plan.
      if (!await scopedTarget(root, path).catch(error => {
        if (errorCode(error) !== 'ENOENT') throw error;
      })) return { status: 'blocked', reason: 'missing_target_directory', path };
      if (process.platform === 'win32' && [original, changed].some(file => file && !(file.mode & 0o200))) {
        return { status: 'blocked', reason: 'read_only_target', path };
      }
      if (original) await writeAtomically(join(pending, `before-${index}`), original.bytes, { createOnly: true });
      if (changed) await writeAtomically(join(pending, `after-${index}`), changed.bytes, { createOnly: true });
      changes.push({ index, next: { hash: next.hash, mode: next.mode } });
    }

    if (reviewRevision !== undefined && reviewRevision !== stageReviewRevision(files, changes)) {
      return { status: 'blocked', reason: 'review_changed' };
    }
    const journal: Journal = { version: 1, scopeHash: hash(json(files)), state: 'applying', started: 0, changes };
    await writeJournal(pending, journal);
    await renameWithRetry(pending, transaction);
    published = true;
    try {
      for (const [position, { index, next }] of changes.entries()) {
        const baseline = files[index]!;
        await assertMatch(root, baseline.path, baseline);
        const snapshot = await readSnapshotBytes(transaction, `after-${index}`, next);
        journal.started = position + 1;
        await writeJournal(transaction, journal);
        let attempted = false;
        try {
          await publishFile(root, transaction, baseline.path, baseline, next, snapshot, () => { attempted = true; });
        } catch (error) {
          if (!attempted) {
            // The final verification failed before any mutation of this file.
            // Keep the earlier writes in the journal so recovery can undo them.
            journal.started = position;
            await writeJournal(transaction, journal);
          }
          throw error;
        }
      }
      await writeJournal(transaction, { ...journal, state: 'applied' });
      return { status: 'applied', changed: changes.length };
    } catch (error) {
      // Reload the durable frontier before rolling back, including a write that
      // may have completed just before the process observed a failure.
      const recovered = await recoverStageTransaction(root, directory, files);
      if (recovered.status !== 'rolled_back') return recovered;
      return { status: 'rolled_back', reason: 'apply_failed', ...errorDetail(error) };
    }
  } finally {
    if (!published) {
      const name = relative(directory, pending);
      if (transientTransaction.test(name)) await discardTransaction(directory, name).catch(() => undefined);
    }
  }
}

export async function recoverStageTransaction(root: string, directory: string, files: StagedFile[]) {
  const journal = await readStageJournal(directory, files);
  if (!journal || journal.state !== 'applying') return { status: journal?.state ?? 'no_transaction' };
  const transaction = join(directory, transactionName);
  const restore: StageChange[] = [];
  try {
    // Validate all affected paths and backups before replacing any original.
    for (const change of journal.changes.slice(0, journal.started)) {
      const baseline = files[change.index]!;
      const current = fileRecord(baseline.path, await readScopedFile(root, baseline.path));
      if (sameFingerprint(current, baseline)) continue;
      if (!sameFingerprint(current, change.next)) {
        return { status: 'interrupted', reason: 'recovery_drift', path: baseline.path };
      }
      await readSnapshotBytes(transaction, `before-${change.index}`, baseline);
      restore.push(change);
    }
    for (const { index, next } of restore.reverse()) {
      const baseline = files[index]!;
      const snapshot = await readSnapshotBytes(transaction, `before-${index}`, baseline);
      await publishFile(root, transaction, baseline.path, next, baseline, snapshot);
    }
    await writeJournal(transaction, { ...journal, state: 'rolled_back', started: 0 });
    return { status: 'rolled_back' };
  } catch (error) {
    return { status: 'interrupted', reason: 'recovery_failed', ...errorDetail(error) };
  }
}

export async function readStageJournal(directory: string, files: StagedFile[]): Promise<Journal | undefined> {
  const transaction = await jobDirectory(directory, [transactionName], false).catch(error => {
    if (errorCode(error) !== 'ENOENT') throw error;
  });
  if (!transaction) return;
  const { bytes } = await readBoundedFile(join(transaction, journalName), { whole: true, stable: true, maxBytes: 128 * 1024 });
  const invalid = () => new RuntimeError('Invalid Relay apply journal.');
  let record: Record<string, unknown> | undefined;
  try {
    record = object(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw invalid();
  }
  if (!record || record.version !== 1 || record.scopeHash !== hash(json(files)) ||
      (record.state !== 'applying' && record.state !== 'applied' && record.state !== 'rolled_back') ||
      typeof record.started !== 'number' || !Number.isSafeInteger(record.started) || record.started < 0 ||
      !Array.isArray(record.changes) || record.changes.length > files.length || record.started > record.changes.length ||
      (record.state === 'applied' && record.started !== record.changes.length) ||
      (record.state === 'rolled_back' && record.started !== 0)) throw invalid();
  let lastIndex = -1;
  const changes = record.changes.map((value: unknown) => {
    const change = object(value);
    const index = change?.index;
    const next = object(change?.next);
    if (typeof index !== 'number' || !Number.isInteger(index) || index <= lastIndex || !files[index] || !next) throw invalid();
    lastIndex = index;
    const { hash, mode } = next;
    if (hash === null && mode === null) return { index, next: { hash, mode } };
    if (typeof hash !== 'string' || !stageDigestPattern.test(hash) || typeof mode !== 'number' ||
        !Number.isInteger(mode) || mode < 0 || mode > 0o777) throw invalid();
    return { index, next: { hash, mode } };
  });
  return { version: 1, scopeHash: record.scopeHash, state: record.state, started: record.started, changes };
}

async function assertMatch(root: string, path: string, expected: StageFingerprint, requireSingleLink = false): Promise<void> {
  const current = fileRecord(path, await readScopedFile(root, path, { requireSingleLink }));
  if (!sameFingerprint(current, expected)) throw new RuntimeError('An original changed during Relay apply.');
}

async function publishFile(root: string, transaction: string, path: string, expected: StageFingerprint,
  next: StageFingerprint, bytes: Buffer | undefined, markAttempt?: () => void) {
  const target = await scopedTarget(root, path);
  const verify = async () => {
    await assertMatch(root, path, expected);
    markAttempt?.();
  };
  if (bytes && next.mode !== null) {
    await writeAtomically(target, bytes, {
      tempDir: transaction, mode: next.mode, createOnly: expected.hash === null, beforePublish: verify,
    });
  } else {
    await unlinkWithRetry(target, verify);
  }
  // A new file can still share its private publication link if cleanup failed.
  await assertMatch(root, path, next, expected.hash === null);
}

async function readSnapshotBytes(transaction: string, name: string, expected: StageFingerprint) {
  if (expected.hash === null) return;
  const snapshot = await readScopedFile(transaction, name);
  if (!snapshot || fileRecord(name, snapshot).hash !== expected.hash) {
    throw new RuntimeError('A Relay apply snapshot is missing or changed.');
  }
  return snapshot.bytes;
}

function writeJournal(directory: string, journal: Journal) {
  return writeAtomically(join(directory, journalName), json(journal));
}

async function discardTransaction(directory: string, name: string) {
  await rm(await jobDirectory(directory, [name], false), recursiveCleanup);
}

function errorDetail(error: unknown) {
  const code = errorCode(error);
  return code && /^[A-Z][A-Z0-9_]{1,31}$/.test(code) ? { code } : {};
}
