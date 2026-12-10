import type { CodexAnalyticsResume, CodexHistoryProof } from '../../shared/analytics';
import type { AnalyticsFileCheckpoint } from './index-schema';
import type { AnalyticsWorkerClient } from './worker-client';
import type { AnalyticsScanFile, ScanCursor } from './worker-contract';

type Checkpoints = Record<string, AnalyticsFileCheckpoint>;

function rolloutsBySession(files: Checkpoints): Map<string, string[]> {
  const sessions = new Map<string, string[]>();
  for (const [handle, file] of Object.entries(files)) {
    const session = file.codex?.lineage?.session;
    if (!session) continue;
    const handles = sessions.get(session) ?? [];
    handles.push(handle);
    sessions.set(session, handles);
  }
  return sessions;
}

function parentCandidates(file: AnalyticsFileCheckpoint, files: Checkpoints, sessions: Map<string, string[]>) {
  const lineage = file.codex?.lineage;
  const fork = lineage?.fork;
  const cutoff = lineage?.startedAt;
  if (!fork?.inherited || !cutoff) return [];
  const required = fork.inherited;
  // A verified parent must predate the child. This also keeps malformed lineage
  // cycles from making every copy disappear from the totals.
  return (sessions.get(fork.parent) ?? []).flatMap(handle => {
    const parent = files[handle];
    const parentLineage = parent?.codex?.lineage;
    const history = parentLineage?.history;
    if (!parent || !parentLineage?.startedAt || parentLineage.startedAt >= cutoff || !history || history.count < required.count) return [];
    return [{ handle, parent, required }];
  });
}

function recordedDigest(file: AnalyticsFileCheckpoint, required: CodexHistoryProof): string | undefined {
  const history = file.codex?.lineage?.history;
  if (history?.count === required.count) return history.digest;
  return file.codexProofs?.found[String(required.count)];
}

export function verifiedForks(files: Checkpoints): Set<AnalyticsFileCheckpoint> {
  const sessions = rolloutsBySession(files);
  return new Set(Object.values(files).filter(file => parentCandidates(file, files, sessions)
    .some(({ parent, required }) => recordedDigest(parent, required) === required.digest)));
}

export async function collectCodexLineageProofs(root: string, files: readonly AnalyticsScanFile[], checkpoints: Checkpoints,
  worker: Pick<AnalyticsWorkerClient, 'scan'>, signal: AbortSignal): Promise<boolean> {
  const sessions = rolloutsBySession(checkpoints);
  const requested = new Map<string, Set<number>>();
  const demanded = new Map<string, Set<string>>();
  let changed = false;
  for (const file of Object.values(checkpoints)) {
    signal.throwIfAborted();
    const candidates = parentCandidates(file, checkpoints, sessions);
    for (const { handle, required } of candidates) {
      const counts = demanded.get(handle) ?? new Set<string>();
      counts.add(String(required.count));
      demanded.set(handle, counts);
    }
    const matched = candidates.find(({ parent, required }) => recordedDigest(parent, required) === required.digest);
    if (matched) {
      const { handle, parent, required } = matched;
      if (parent.codexProofs?.found[String(required.count)] !== required.digest) {
        const { byteOffset, discardingLine } = parent;
        const progress = parent.codexProofs ?? { byteOffset, ...(discardingLine && { discardingLine }), history: required, found: {} };
        checkpoints[handle] = { ...parent, codexProofs: { ...progress, found: { ...progress.found, [required.count]: required.digest } } };
        changed = true;
      }
      continue;
    }
    for (const { handle, parent, required } of candidates) {
      if (recordedDigest(parent, required) !== undefined) continue;
      const counts = requested.get(handle) ?? new Set<number>();
      counts.add(required.count);
      requested.set(handle, counts);
    }
  }
  if (pruneUnusedProofs(checkpoints, demanded)) changed = true;
  const targets = files.filter(({ handle }) => requested.has(handle));
  if (targets.length === 0) return changed;

  const previous: Record<string, ScanCursor> = {};
  const decoderState: Record<string, CodexAnalyticsResume> = {};
  const proofTargets: Record<string, readonly number[]> = {};
  for (const { handle } of targets) {
    const counts = Array.from(requested.get(handle) ?? []);
    proofTargets[handle] = counts;
    const parent = checkpoints[handle];
    const progress = parent?.codexProofs;
    if (!parent || !progress || counts.some(count => count <= (progress.history?.count ?? 0))) continue;
    const { dev, ino, mtimeMs, size } = parent;
    const { byteOffset, discardingLine, history } = progress;
    previous[handle] = { dev, ino, mtimeMs, size, byteOffset, ...(discardingLine && { discardingLine }) };
    decoderState[handle] = { lineage: { inspected: true, ...(history && { history }) } };
  }

  const result = await worker.scan({ root, files: targets, previous,
    codex: { previous: decoderState, proofTargets } }, signal);
  for (const [handle, scanned] of Object.entries(result.files)) {
    const parent = checkpoints[handle];
    const { dev, ino, mtimeMs, size, byteOffset, discardingLine } = scanned.cursor;
    const matches = scanned.codex?.proofs;
    if (!parent || !matches || byteOffset > parent.byteOffset || parent.dev !== dev || parent.ino !== ino ||
        parent.mtimeMs !== mtimeMs || parent.size !== size) continue;
    const prior = parent.codexProofs;
    if (prior?.byteOffset === byteOffset && prior.discardingLine === discardingLine && Object.keys(matches).length === 0) continue;
    const history = scanned.codex?.state.lineage?.history;
    checkpoints[handle] = { ...parent, codexProofs: { byteOffset, ...(discardingLine && { discardingLine }),
      ...(history && { history }), found: { ...prior?.found, ...matches } } };
    changed = true;
  }
  return changed;
}

function pruneUnusedProofs(checkpoints: Checkpoints, demanded: ReadonlyMap<string, Set<string>>): boolean {
  let changed = false;
  for (const [handle, file] of Object.entries(checkpoints)) {
    const codexProofs = file.codexProofs;
    if (!codexProofs) continue;
    const counts = demanded.get(handle);
    if (!counts) {
      const { codexProofs: _unused, ...checkpoint } = file;
      checkpoints[handle] = checkpoint;
      changed = true;
      continue;
    }
    const found = Object.entries(codexProofs.found);
    const retained = found.filter(([count]) => counts.has(count));
    if (retained.length === found.length) continue;
    checkpoints[handle] = { ...file, codexProofs: { ...codexProofs, found: Object.fromEntries(retained) } };
    changed = true;
  }
  return changed;
}
