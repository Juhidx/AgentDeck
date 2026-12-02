import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { AgentEvent, eventIdentifier, isProvider, relayJobIdentifier } from '../../shared/events';
import { LiveSession, SessionStatus } from '../../shared/sessions';
import { localDirectory, object } from '../files';
import { fleetDir } from '../paths';
import { activityRetentionMs } from '../stored-event';

const maxMetadataBytes = 64 * 1024;
const maxRows = 300;
const jobFile = /^([a-z0-9_-]{1,160})\.json$/i;

const providers = {
  agy: 'antigravity', antigravity: 'antigravity', claude: 'claude', codex: 'codex',
  copilot: 'copilot', cursor: 'cursor', kimi: 'kimi', shell: 'shell',
} as const satisfies Record<string, LiveSession['provider']>;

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

/** Reads published Fleet snapshots and durable job metadata. */
export class FleetJobReader {
  constructor(private readonly root = fleetDir(), private readonly clock = Date.now) {}

  async read(): Promise<LiveSession[]> {
    const jobs = join(this.root, 'jobs');
    const directory = await lstat(jobs).catch(() => undefined);
    if (!directory?.isDirectory()) return [];
    const entries = await localDirectory(jobs).catch(() => []);
    const cutoff = this.clock() - activityRetentionMs;
    const rows: LiveSession[] = [];
    const names = entries.filter(entry => entry.isFile() && jobFile.test(entry.name));
    for (let index = 0; index < names.length; index += 24) {
      const batch = await Promise.all(names.slice(index, index + 24).map(async entry => {
        const path = join(jobs, entry.name);
        const id = jobFile.exec(entry.name)?.[1];
        if (id) return this.readRow(path, id, cutoff);
      }));
      for (const row of batch) if (row) rows.push(row);
    }
    return rows.sort((a, b) => b.last.occurredAt.localeCompare(a.last.occurredAt) ||
      a.sessionId.localeCompare(b.sessionId)).slice(0, maxRows);
  }

  private async readRow(path: string, id: string, cutoff: number): Promise<LiveSession | undefined> {
    const record = await readMetadata(path);
    if (!record) return;
    if (record.jobId === id && relayJobIdentifier(id)) {
      const snapshot = await readDurableSnapshot(record, id).catch(() => undefined);
      if (snapshot) {
        const row = jobRow(snapshot, id, cutoff);
        if (!row) return;
        row.relayJobId = id;
        row.origin = 'relay';
        const parentJobId = relayJobIdentifier(record.parentJobId);
        if (parentJobId && parentJobId !== id) row.parentJobId = parentJobId;
        const parentSessionId = eventIdentifier(record.parentSessionId);
        if (isProvider(record.parentProvider) && parentSessionId) {
          row.parentProvider = record.parentProvider;
          row.parentSessionId = parentSessionId;
        }
        return row;
      }
      // Some producers carry a legacy snapshot on the same row as the pointer.
    }
    if (record.id === id) return jobRow({
      agent: record.agent, state: record.state, workdir: record.cwd,
      startedAt: fleetTime(record.started), heartbeatAt: fleetTime(record.beat),
      step: record.step, total: record.total,
      feedSource: record.source, nativeSessionId: record.session_id,
    }, id, cutoff);
  }
}

async function readMetadata(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const before = await lstat(path);
    if (!before.isFile() || before.size > maxMetadataBytes) return;
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > maxMetadataBytes) return;
      const bytes = Buffer.alloc(opened.size);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      return object(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')));
    } finally {
      await file.close();
    }
  } catch {
    // Fleet publishes with atomic replacement. A removed, locked or malformed row can be skipped.
  }
}

async function readDurableSnapshot(pointer: Record<string, unknown>, id: string): Promise<FleetSnapshot | undefined> {
  const { workdir, durableRunDir } = pointer;
  if (!localAbsolutePath(workdir) || !localAbsolutePath(durableRunDir)) return;
  const target = ['.worker-state', 'durable-jobs', 'runs', id];
  if (relative(join(workdir, ...target), durableRunDir) !== '') return;
  const workspace = await realpath(workdir);
  if (!localAbsolutePath(workspace)) return;
  const store = await regularChildDirectory(workspace, target.slice(0, 2));
  if (!store) return;
  const [jobs, run] = await Promise.all([
    regularChildDirectory(store, ['jobs']),
    regularChildDirectory(store, target.slice(2)),
  ]);
  // Frenemy 2.0.0 writes the status into jobs/<id>.json. AgentDeck's documented
  // per-run layout keeps it in meta.json.
  const legacy = jobs && durableSnapshot(await readMetadata(join(jobs, `${id}.json`)), id, workdir);
  return legacy || (run ? durableSnapshot(await readMetadata(join(run, 'meta.json')), id, workdir) : undefined);
}

async function regularChildDirectory(parent: string, parts: readonly string[]): Promise<string | undefined> {
  for (const part of parts) {
    parent = join(parent, part);
    const info = await lstat(parent).catch(() => undefined);
    if (!info?.isDirectory()) return;
  }
  if (relative(parent, await realpath(parent)) === '') return parent;
}

function localAbsolutePath(value: unknown): value is string {
  if (typeof value !== 'string' || !isAbsolute(value) || /[\0\r\n]/.test(value)) return false;
  return process.platform !== 'win32' || /^[a-z]:[\\/][^:]*$/i.test(value);
}

function durableSnapshot(record: Record<string, unknown> | undefined, id: string, workdir: string): FleetSnapshot | undefined {
  if (!record || (record.id ?? record.jobId) !== id) return;
  const { agent, status } = record;
  const startedAt = durableTime(record.created_at);
  if (typeof agent !== 'string' || !Object.hasOwn(providers, agent.toLowerCase()) ||
      typeof status !== 'string' || !startedAt) return;
  const state = status === 'completed' ? 'done' : status === 'submitting' ? 'queued' :
    status === 'start_interrupted' ? 'cancelled' : status;
  if (!Object.hasOwn(states, state)) return;
  return {
    agent, state, workdir, startedAt, heartbeatAt: durableTime(object(record.runner)?.heartbeat_at),
    finishedAt: durableTime(record.finished_at), step: record.step, total: record.total,
  };
}

function jobRow(snapshot: FleetSnapshot, id: string, cutoff: number): LiveSession | undefined {
  const agent = typeof snapshot.agent === 'string' ? snapshot.agent.toLowerCase() : '';
  if (!Object.hasOwn(providers, agent) || typeof snapshot.state !== 'string' || !Object.hasOwn(states, snapshot.state)) return;
  const provider = providers[agent as keyof typeof providers];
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
  const projectLabel = projectName(snapshot.workdir);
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

function projectName(path: unknown): string | undefined {
  if (typeof path !== 'string') return;
  const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1)?.trim();
  // A restricted label keeps shell commands, URLs and arbitrary path text out of Live messages.
  if (name && /^[\p{L}\p{M}\p{N}_. -]{1,80}$/u.test(name) && name !== '.' && name !== '..') return name;
}
