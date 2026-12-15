import { lstat, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { AgentEvent, eventIdentifier, isProvider, relayJobIdentifier } from '../../shared/events';
import { normalizeProviderAlias, type Provider } from '../../shared/providers';
import { DurableJobSummary, isRelayProvider, relayLogStreams, RelayLogStream, RelayModelOverrides, RelayProvider,
  RelayQuiescence } from '../../shared/relay';
import { LiveSession, SessionStatus } from '../../shared/sessions';
import { errorCode, fileStamp, ignoreMissingOrTransient, localDirectory, object, readBoundedFile, RuntimeError, statStamp } from '../files';
import { fleetDir } from '../paths';
import { workspaceLabel } from '../project-label';
import { FileReadCache, LruCache } from '../read-cache';
import { maxRelayStageManifestBytes, readRelayMetadata, readRelayOverrides, recoverableFailureFinishedAt, relayJobOwner, relayStageKind,
  relayStageParts } from '../relay-metadata';
import { activityRetentionMs } from '../stored-event';
import { absoluteLocalPath, regularChildDirectory } from '../workspace-paths';

const maxMetadataBytes = 64 * 1024;
const maxRows = 300;
const jobFile = /^([a-z0-9_-]{1,160})\.json$/i;

const states = {
  queued: { status: 'ready', kind: 'agent.idle', sourceEvent: 'FleetQueued' },
  running: { status: 'active', kind: 'agent.active', sourceEvent: 'FleetRunning' },
  cancelling: { status: 'active', kind: 'agent.active', sourceEvent: 'FleetCancelling' },
  done: { status: 'finished', kind: 'agent.finished', sourceEvent: 'FleetDone' },
  failed: { status: 'failed', kind: 'agent.failed', sourceEvent: 'FleetFailed' },
  timed_out: { status: 'failed', kind: 'agent.failed', sourceEvent: 'FleetTimedOut' },
  runner_lost: { status: 'failed', kind: 'agent.failed', sourceEvent: 'FleetRunnerLost' },
  cancelled: { status: 'interrupted', kind: 'agent.interrupted', sourceEvent: 'FleetCancelled' },
} as const satisfies Record<string, { status: SessionStatus; kind: AgentEvent['kind']; sourceEvent: string }>;

const terminalStates = new Set<keyof typeof states>(['done', 'failed', 'timed_out', 'runner_lost', 'cancelled']);

interface FleetSnapshot {
  agent: unknown;
  state: unknown;
  startedAt: string | undefined;
  heartbeatAt: string | undefined;
  finishedAt?: string | undefined;
  workdir: unknown;
  step: unknown;
  total: unknown;
  feedSource?: unknown;
  nativeSessionId?: unknown;
}

interface DurableSnapshot extends FleetSnapshot {
  state: keyof typeof states;
  startedAt: string;
  timeoutSeconds?: number | undefined;
  maxSilenceSeconds?: number;
  supervisor?: DurableJobSummary['supervisor'];
  quiescence?: RelayQuiescence | undefined;
  ownedRun?: { workspace: string; directory: string };
  recoverableFailure?: boolean;
  stageId?: string;
  requestedOverrides?: RelayModelOverrides;
}

export interface RelayJobEntry {
  summary: DurableJobSummary;
  cancelWorkspace?: string;
  recoverWorkspace?: string;
  reviewWorkspace?: string;
  abandonWorkspace?: string;
  ownedWorkspace?: string;
  logSizes?: { stream: RelayLogStream; bytes: number }[];
}

interface FleetJobQuery {
  provider?: RelayProvider;
  workspace?: string;
  jobId?: string;
  includeLogSizes?: boolean;
}

interface ResolvedDurable {
  snapshot: DurableSnapshot;
  workspace: string;
  metaPath: string;
  metaStamp: string;
}

interface CachedTerminalDurable {
  pointerStamp: string;
  metaPath: string;
  metaStamp: string;
  workspace: string;
  parentProvider?: Provider;
  parentJobId?: string;
  parentSessionId?: string;
  snapshot: DurableSnapshot;
  updatedAtMs: number;
}

interface CachedTerminalLegacy {
  pointerStamp: string;
  row: LiveSession | undefined;
  updatedAtMs: number;
}

interface MetadataEntry {
  record: Record<string, unknown> | undefined;
  stamp: string;
}

/** Reads published Fleet snapshots and durable job metadata. */
export class FleetJobReader {
  private readonly metadata = new FileReadCache<MetadataEntry>(maxRows * 3);
  private readonly terminalDurable = new LruCache<string, CachedTerminalDurable>(maxRows * 4);
  private readonly terminalLegacy = new LruCache<string, CachedTerminalLegacy>(maxRows * 4);
  private readonly loadMetadata = async (path: string, maxBytes: number): Promise<MetadataEntry> => {
    const { bytes, info } = await readBoundedFile(path, { maxBytes, whole: true });
    const data: unknown = JSON.parse(bytes.toString('utf8'));
    return { record: object(data), stamp: statStamp(info) };
  };

  private readonly readMetadataEntry = (path: string, maxBytes = maxMetadataBytes) =>
    readRelayMetadata(() => this.metadata.read(path, () => this.loadMetadata(path, maxBytes))).catch(() => undefined);

  private readonly readMetadata = async (path: string, maxBytes = maxMetadataBytes) =>
    (await this.readMetadataEntry(path, maxBytes))?.record;

  constructor(private readonly root?: string, private readonly clock = Date.now) {}

  async read(): Promise<LiveSession[]> {
    const cutoff = this.clock() - activityRetentionMs;
    const rows = await this.scan((path, id) => this.readRow(path, id, cutoff));
    rows.sort((a, b) => b.last.occurredAt.localeCompare(a.last.occurredAt) || a.sessionId.localeCompare(b.sessionId));
    const newest = new Map<string, LiveSession>();
    for (const row of rows) {
      const key = `${row.provider}:${row.sessionId}`;
      if (!newest.has(key)) newest.set(key, row);
      if (newest.size >= maxRows) break;
    }
    return [...newest.values()];
  }

  async readRelayJobs(query: FleetJobQuery = {}): Promise<DurableJobSummary[]> {
    return (await this.readRelayEntries(query)).map(entry => entry.summary);
  }

  async readRelayEntries(query: FleetJobQuery = {}): Promise<RelayJobEntry[]> {
    const workspace = query.workspace === undefined ? undefined : await resolveWorkspace(query.workspace);
    if (query.jobId !== undefined) {
      const id = relayJobIdentifier(query.jobId);
      if (!id) throw new RuntimeError('The Relay job ID must contain 16 lowercase hexadecimal characters.');
      const directory = await this.jobsDirectory(true);
      const entry = directory && await this.readRelayEntry(join(directory, `${id}.json`), id, workspace, query.provider, query.includeLogSizes);
      return entry ? [entry] : [];
    }
    const cutoff = this.clock() - activityRetentionMs;
    const rows = await this.scan(async (path, id) => {
      const entry = await this.readRelayEntry(path, id, workspace, query.provider, query.includeLogSizes, cutoff);
      const summary = entry?.summary;
      if (summary && (summary.status === 'running' || summary.status === 'cancelling' ||
          Date.parse(relayUpdatedAt(summary)) >= cutoff)) return entry;
    }, true);
    return rows.sort((a, b) => relayUpdatedAt(b.summary).localeCompare(relayUpdatedAt(a.summary)) ||
      a.summary.jobId.localeCompare(b.summary.jobId))
      .slice(0, maxRows);
  }

  private async readRelayEntry(path: string, id: string, workspace?: string, expectedProvider?: RelayProvider,
    includeLogSizes = false, cutoff?: number): Promise<RelayJobEntry | undefined> {
    const pointerStamp = await fileStamp(path);
    if (!pointerStamp) return;
    let job: DurableSnapshot | undefined;
    let parentProvider: Provider | undefined;
    const cached = await this.validTerminalDurable(path, pointerStamp);
    if (cached) {
      if (cutoff !== undefined && cached.updatedAtMs < cutoff) return;
      if (workspace !== undefined && relative(workspace, cached.workspace) !== '') return;
      job = cached.snapshot;
      parentProvider = cached.parentProvider;
    } else {
      const pointerEntry = await this.readMetadataEntry(path);
      const pointer = pointerEntry?.record;
      if (!pointerEntry || pointer?.jobId !== id) return;
      const resolved = await this.readDurable(pointer, id, workspace);
      if (!resolved) return;
      job = resolved.snapshot;
      parentProvider = isProvider(pointer.parentProvider) ? pointer.parentProvider : undefined;
      if (terminalStates.has(job.state)) {
        this.cacheTerminalDurable(path, pointerEntry.stamp, pointer, id, resolved);
      }
      if (cutoff !== undefined && terminalStates.has(job.state) && snapshotUpdatedAtMs(job) < cutoff) return;
    }
    const provider = normalizeProviderAlias(job.agent);
    if (!isRelayProvider(provider) || (expectedProvider !== undefined && provider !== expectedProvider)) return;
    const ownActive = job.ownedRun && (job.state === 'running' || job.state === 'queued') ? job.ownedRun : undefined;
    const cancellationRequested = ownActive && await lstat(join(ownActive.directory, 'stop'))
      .then(info => info.isFile(), () => false);
    const cancelWorkspace = cancellationRequested ? undefined : ownActive?.workspace;
    const [stageAction, logSizes] = await Promise.all([
      this.stageAction(job, id),
      includeLogSizes && ownActive ? readLogSizes(ownActive.directory) : undefined,
    ]);
    return {
      summary: {
        jobId: id, provider, parentProvider,
        workdirLabel: workspaceLabel(job.workdir), status: cancellationRequested ? 'cancelling' : job.state === 'done' ? 'completed' : job.state,
        startedAt: job.startedAt, lastHeartbeatAt: job.heartbeatAt, finishedAt: job.finishedAt,
        timeoutSeconds: job.timeoutSeconds, supervisor: job.supervisor, quiescence: job.quiescence,
        ...(job.maxSilenceSeconds && { maxSilenceSeconds: job.maxSilenceSeconds }),
        ...(job.stageId && { stageId: job.stageId }),
        ...(job.requestedOverrides && { requestedOverrides: job.requestedOverrides }),
        ...(cancelWorkspace && { canCancel: true }),
      },
      ...(cancelWorkspace && { cancelWorkspace }),
      ...(job.ownedRun && job.recoverableFailure && { recoverWorkspace: job.ownedRun.workspace }),
      ...(stageAction?.kind === 'review' && { reviewWorkspace: stageAction.workspace }),
      ...(stageAction?.kind === 'abandon' && { abandonWorkspace: stageAction.workspace }),
      ...(job.ownedRun && { ownedWorkspace: job.ownedRun.workspace }),
      ...(logSizes?.length && { logSizes }),
    };
  }

  private async stageAction(job: DurableSnapshot, jobId: string) {
    if (!job.stageId || !job.ownedRun || job.quiescence?.state !== 'verified_stopped' ||
        job.state === 'queued' || job.state === 'running' || job.state === 'cancelling') return;
    const { scope } = job.quiescence;
    if (scope !== 'job_object' && (scope !== 'not_launched' || job.state === 'done')) return;
    const { workspace } = job.ownedRun;
    const stage = await regularChildDirectory(workspace, [...relayStageParts, job.stageId]).catch(() => undefined);
    if (!stage) return;
    const manifest = await this.readMetadata(join(stage, 'stage.json'), maxRelayStageManifestBytes);
    if (manifest?.kind !== relayStageKind || manifest.version !== 1 || manifest.id !== job.stageId || manifest.job_id !== jobId) return;
    // This is a display hint. The runtime checks the journal and stop receipt under lock for every action.
    const transaction = await regularChildDirectory(stage, ['transaction']).catch(() => undefined);
    if (!transaction || (await this.readMetadata(join(transaction, 'journal.json')))?.state === 'rolled_back') {
      return { workspace, kind: scope === 'job_object' ? 'review' : 'abandon' } as const;
    }
  }

  private async jobsDirectory(strict: boolean): Promise<string | undefined> {
    const jobs = join(this.root ?? fleetDir(), 'jobs');
    const directory = await lstat(jobs).catch(error => {
      if (strict && errorCode(error) !== 'ENOENT') throw error;
    });
    if (!directory) return;
    if (directory.isDirectory()) return jobs;
    if (strict) throw new RuntimeError('Fleet jobs must be stored in a local directory.');
  }

  private async scan<Row>(read: (path: string, id: string) => Promise<Row | undefined>, durableOnly = false): Promise<Row[]> {
    const jobs = await this.jobsDirectory(durableOnly);
    if (!jobs) return [];
    const entries = await localDirectory(jobs).catch(error => {
      if (durableOnly) throw error;
      return [];
    });
    const rows: Row[] = [];
    const names = entries.filter(entry => entry.isFile() && jobFile.test(entry.name));
    for (let index = 0; index < names.length; index += 24) {
      const batch = await Promise.all(names.slice(index, index + 24).map(async entry => {
        const id = jobFile.exec(entry.name)?.[1];
        if (id && (!durableOnly || relayJobIdentifier(id))) return read(join(jobs, entry.name), id);
      }));
      for (const row of batch) if (row !== undefined) rows.push(row);
    }
    return rows;
  }

  private async validTerminalDurable(path: string, pointerStamp: string): Promise<CachedTerminalDurable | undefined> {
    const cached = this.terminalDurable.get(path);
    if (!cached || cached.pointerStamp !== pointerStamp) return;
    if (await fileStamp(cached.metaPath) === cached.metaStamp) return cached;
    this.terminalDurable.delete(path);
  }

  private cacheTerminalDurable(
    path: string,
    pointerStamp: string,
    pointer: Record<string, unknown>,
    id: string,
    resolved: ResolvedDurable,
  ): void {
    const parentJobId = relayJobIdentifier(pointer.parentJobId);
    const parentSessionId = eventIdentifier(pointer.parentSessionId);
    const parentProvider = isProvider(pointer.parentProvider) ? pointer.parentProvider : undefined;
    this.terminalDurable.set(path, {
      pointerStamp,
      metaPath: resolved.metaPath,
      metaStamp: resolved.metaStamp,
      workspace: resolved.workspace,
      ...(parentProvider && { parentProvider }),
      ...(parentJobId && parentJobId !== id && { parentJobId }),
      ...(parentSessionId && { parentSessionId }),
      snapshot: resolved.snapshot,
      updatedAtMs: snapshotUpdatedAtMs(resolved.snapshot),
    });
  }

  private readDurable(pointer: Record<string, unknown>, id: string, workspace?: string) {
    return readDurableSnapshot(pointer, id, this.readMetadataEntry, workspace).catch(() => undefined);
  }

  private async readRow(path: string, id: string, cutoff: number): Promise<LiveSession | undefined> {
    const pointerStamp = await fileStamp(path);
    if (!pointerStamp) return;
    const cachedDurable = await this.validTerminalDurable(path, pointerStamp);
    if (cachedDurable) {
      if (cachedDurable.updatedAtMs < cutoff) return;
      return durableLiveRow(cachedDurable.snapshot, id, cutoff, cachedDurable.parentJobId,
        cachedDurable.parentProvider, cachedDurable.parentSessionId);
    }
    const cachedLegacy = this.terminalLegacy.get(path);
    if (cachedLegacy && cachedLegacy.pointerStamp === pointerStamp) {
      return cachedLegacy.updatedAtMs < cutoff ? undefined : cachedLegacy.row;
    }
    const pointerEntry = await this.readMetadataEntry(path);
    const record = pointerEntry?.record;
    if (!pointerEntry || !record) return;
    if (record.jobId === id && relayJobIdentifier(id)) {
      const resolved = await this.readDurable(record, id);
      if (resolved) {
        if (terminalStates.has(resolved.snapshot.state)) {
          this.cacheTerminalDurable(path, pointerEntry.stamp, record, id, resolved);
        }
        const parentJobId = relayJobIdentifier(record.parentJobId);
        const parentSessionId = eventIdentifier(record.parentSessionId);
        const parentProvider = isProvider(record.parentProvider) ? record.parentProvider : undefined;
        return durableLiveRow(resolved.snapshot, id, cutoff, parentJobId && parentJobId !== id ? parentJobId : undefined,
          parentProvider, parentSessionId);
      }
      // Some producers carry a legacy snapshot on the same row as the pointer.
    }
    if (record.id === id) {
      const snapshot: FleetSnapshot = {
        agent: record.agent, state: record.state, workdir: record.cwd,
        startedAt: fleetTime(record.started), heartbeatAt: fleetTime(record.beat),
        step: record.step, total: record.total,
        feedSource: record.source, nativeSessionId: record.session_id,
      };
      const row = jobRow(snapshot, id, cutoff);
      if (typeof snapshot.state === 'string' && terminalStates.has(snapshot.state as keyof typeof states)) {
        const occurredAt = snapshot.finishedAt ?? snapshot.heartbeatAt ?? snapshot.startedAt;
        const updatedAtMs = occurredAt ? Date.parse(occurredAt) : 0;
        this.terminalLegacy.set(path, { pointerStamp: pointerEntry.stamp, row, updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0 });
      }
      return row;
    }
  }
}

async function readLogSizes(directory: string) {
  const sizes = await Promise.all(relayLogStreams.map(async stream => {
    const info = await lstat(join(directory, `${stream}.log`)).catch(ignoreMissingOrTransient);
    if (info?.isFile()) return { stream, bytes: info.size };
  }));
  return sizes.filter(size => size !== undefined);
}

async function readDurableSnapshot(pointer: Record<string, unknown>, id: string,
  readMetadataEntry: (path: string, maxBytes?: number) => Promise<MetadataEntry | undefined>,
  workspaceScope?: string): Promise<ResolvedDurable | undefined> {
  const { workdir, durableRunDir } = pointer;
  if (!absoluteLocalPath(workdir) || !absoluteLocalPath(durableRunDir)) return;
  const target = ['.worker-state', 'durable-jobs', 'runs', id];
  if (relative(join(workdir, ...target), durableRunDir) !== '') return;
  const workspace = await realpath(workdir);
  if (!absoluteLocalPath(workspace)) return;
  if (workspaceScope !== undefined && relative(workspaceScope, workspace) !== '') return;
  const store = await regularChildDirectory(workspace, target.slice(0, 2));
  if (!store) return;
  const [jobs, run] = await Promise.all([
    regularChildDirectory(store, ['jobs']),
    regularChildDirectory(store, target.slice(2)),
  ]);
  // Frenemy 2.0.0 writes the status into jobs/<id>.json. AgentDeck's documented
  // per-run layout keeps it in meta.json.
  const metaPath = run ? join(run, 'meta.json') : undefined;
  const metaEntry = metaPath ? await readMetadataEntry(metaPath) : undefined;
  const record = metaEntry?.record;
  const current = record && durableSnapshot(record, id, workdir);
  if (run && metaPath && metaEntry && current && record?.owner === relayJobOwner && record.id === id && isRelayProvider(record.agent)) {
    const stageId = relayJobIdentifier(record.stage_id);
    const requestedOverrides = readRelayOverrides(record.requested_overrides);
    return {
      workspace,
      metaPath,
      metaStamp: metaEntry.stamp,
      snapshot: { ...current, ownedRun: { workspace, directory: run }, ...(stageId && { stageId }),
        recoverableFailure: object(record.worker) !== undefined && recoverableFailureFinishedAt(record) !== undefined,
        ...(requestedOverrides && { requestedOverrides }) },
    };
  }
  const legacyPath = jobs ? join(jobs, `${id}.json`) : undefined;
  const legacyEntry = legacyPath ? await readMetadataEntry(legacyPath) : undefined;
  const legacy = legacyEntry && durableSnapshot(legacyEntry.record, id, workdir);
  if (legacy && legacyPath && legacyEntry) return { workspace, metaPath: legacyPath, metaStamp: legacyEntry.stamp, snapshot: legacy };
  if (current && metaPath && metaEntry) return { workspace, metaPath, metaStamp: metaEntry.stamp, snapshot: current };
}

async function resolveWorkspace(path: string): Promise<string> {
  const invalid = () => new RuntimeError('The Relay working directory must be an existing absolute local directory.');
  if (path.length > 4096 || !absoluteLocalPath(path)) throw invalid();
  const workspace = await realpath(path).catch(() => undefined);
  if (!absoluteLocalPath(workspace) || !(await lstat(workspace).catch(() => undefined))?.isDirectory()) throw invalid();
  return workspace;
}

function durableSnapshot(record: Record<string, unknown> | undefined, id: string, workdir: string): DurableSnapshot | undefined {
  if (!record || (record.id ?? record.jobId) !== id) return;
  const { agent, status } = record;
  const startedAt = durableTime(record.created_at);
  if (!normalizeProviderAlias(agent) || typeof status !== 'string' || !startedAt) return;
  const state = status === 'completed' ? 'done' : status === 'submitting' ? 'queued' :
    status === 'start_interrupted' ? 'cancelled' : status;
  if (!Object.hasOwn(states, state)) return;
  const quiescence = object(record.quiescence);
  const containment = quiescence?.containment;
  const supervisor = containment === 'windows_job_object_no_breakaway' ? 'windows-job-object' :
    containment === 'posix_process_group' ? 'posix-pgid' : undefined;
  const maxSilenceSeconds = unsignedInteger(record.max_silence_s);
  return {
    agent, state: state as keyof typeof states, workdir, startedAt, heartbeatAt: durableTime(object(record.runner)?.heartbeat_at),
    finishedAt: durableTime(record.finished_at), step: record.step, total: record.total,
    supervisor, timeoutSeconds: unsignedInteger(record.timeout_seconds), quiescence: readQuiescence(quiescence),
    ...(maxSilenceSeconds && { maxSilenceSeconds }),
  };
}

function readQuiescence(report: Record<string, unknown> | undefined): RelayQuiescence | undefined {
  if (!report || report.state === undefined) return;
  if (report.state === 'active') return { state: 'active' };
  if (report.state !== 'verified_stopped') return { state: 'unverified' };
  const { state, containment, method, scope } = report;
  // Frenemy records a method. AgentDeck records the scope directly; early
  // AgentDeck Job Object receipts published only the containment.
  if (containment === 'windows_job_object_no_breakaway' &&
      (method === 'windows_job_object' || (method === undefined && (scope === undefined || scope === 'job_object')))) {
    return { state, scope: 'job_object' };
  }
  if (containment === 'posix_process_group' &&
      (method === 'posix_tree_and_pgid' || (method === undefined && scope === 'process_group'))) {
    return { state, scope: 'process_group' };
  }
  if ((containment === 'none_launched' && method === 'never_launched') ||
      (containment === undefined && method === undefined && scope === 'not_launched')) {
    return { state, scope: 'not_launched' };
  }
  if (containment === 'host_reboot' && method === 'host_rebooted') return { state, scope: 'host_reboot' };
  return { state: 'unverified' };
}

function relayUpdatedAt(job: DurableJobSummary): string {
  return job.finishedAt ?? job.lastHeartbeatAt ?? job.startedAt;
}

function snapshotUpdatedAtMs(snapshot: DurableSnapshot): number {
  const parsed = Date.parse(snapshot.finishedAt ?? snapshot.heartbeatAt ?? snapshot.startedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function durableLiveRow(
  snapshot: DurableSnapshot,
  id: string,
  cutoff: number,
  parentJobId?: string,
  parentProvider?: Provider,
  parentSessionId?: string,
): LiveSession | undefined {
  const row = jobRow(snapshot, id, cutoff);
  if (!row) return;
  row.relayJobId = id;
  row.origin = 'relay';
  if (parentJobId) row.parentJobId = parentJobId;
  if (parentProvider && parentSessionId) {
    row.parentProvider = parentProvider;
    row.parentSessionId = parentSessionId;
  }
  return row;
}

function jobRow(snapshot: FleetSnapshot, id: string, cutoff: number): LiveSession | undefined {
  const provider = normalizeProviderAlias(snapshot.agent);
  if (!provider || typeof snapshot.state !== 'string' || !Object.hasOwn(states, snapshot.state)) return;
  const { status, kind, sourceEvent } = states[snapshot.state as keyof typeof states];
  const { startedAt, heartbeatAt } = snapshot;
  const occurredAt = snapshot.finishedAt ?? heartbeatAt ?? startedAt;
  if (!startedAt || !occurredAt || (status !== 'active' && Date.parse(occurredAt) < cutoff)) return;
  const row: LiveSession = {
    provider, sessionId: `fleet:${id}`, startedAt, turnStartedAt: startedAt, status,
    source: provider === 'shell' ? 'shell' : 'fleet',
    last: { kind, occurredAt, sourceEvent },
  };
  const nativeId = eventIdentifier(snapshot.nativeSessionId);
  if (nativeId && provider === 'antigravity' && snapshot.feedSource === 'agy-subagent-events') {
    row.sessionId = nativeId;
    row.source = 'agyfeed';
    row.isSubagent = true;
    row.origin = 'subagent';
  }
  if (nativeId && provider === 'codex' &&
      (snapshot.feedSource === 'codex-subagent-events' || snapshot.feedSource === 'codex-ide-events')) {
    row.sessionId = nativeId;
    row.source = 'rollout';
    if (snapshot.feedSource === 'codex-subagent-events') {
      row.isSubagent = true;
      row.origin = 'subagent';
    }
  }
  if (heartbeatAt) row.heartbeatAt = heartbeatAt;
  const projectLabel = workspaceLabel(snapshot.workdir);
  if (projectLabel) row.projectLabel = projectLabel;
  const step = unsignedInteger(snapshot.step);
  const total = unsignedInteger(snapshot.total);
  if (step !== undefined && (step > 0 || total)) row.progress = total ? { step, total } : { step };
  return row;
}

function fleetTime(value: unknown): string | undefined {
  // The installed Fleet writer uses Unix seconds in both started and beat.
  const seconds = unsignedInteger(value);
  if (seconds && seconds <= 8_640_000_000_000) return new Date(seconds * 1000).toISOString();
}

function durableTime(value: unknown): string | undefined {
  const milliseconds = unsignedInteger(value);
  if (milliseconds && milliseconds <= 8_640_000_000_000_000) return new Date(milliseconds).toISOString();
}

function unsignedInteger(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d{1,16}$/.test(value)) value = Number(value);
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
}
