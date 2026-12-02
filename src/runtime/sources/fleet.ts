import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { AgentEvent } from '../../shared/events';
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
  running: { status: 'active', kind: 'agent.active', sourceEvent: 'FleetRunning' },
  done: { status: 'finished', kind: 'agent.finished', sourceEvent: 'FleetDone' },
  failed: { status: 'failed', kind: 'agent.failed', sourceEvent: 'FleetFailed' },
  cancelled: { status: 'interrupted', kind: 'agent.interrupted', sourceEvent: 'FleetCancelled' },
} as const satisfies Record<string, { status: SessionStatus; kind: AgentEvent['kind']; sourceEvent: string }>;

/** Reads the published Fleet job snapshots without consulting their notes, commands or sidecar files. */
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
    try {
      const before = await lstat(path);
      if (!before.isFile() || before.size > maxMetadataBytes) return;
      const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const opened = await file.stat();
        if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > maxMetadataBytes) return;
        const bytes = Buffer.alloc(opened.size);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        const record = object(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')));
        if (record?.id !== id) return;
        return jobRow(record, id, cutoff);
      } finally {
        await file.close();
      }
    } catch {
      // Fleet publishes with atomic replacement. A removed, locked or malformed row can be skipped.
    }
  }
}

function jobRow(record: Record<string, unknown>, id: string, cutoff: number): LiveSession | undefined {
  const agent = typeof record.agent === 'string' ? record.agent.toLowerCase() : '';
  if (!Object.hasOwn(providers, agent) || typeof record.state !== 'string' || !Object.hasOwn(states, record.state)) return;
  const provider = providers[agent as keyof typeof providers];
  const { status, kind, sourceEvent } = states[record.state as keyof typeof states];
  const startedAt = fleetTime(record.started);
  const heartbeatAt = fleetTime(record.beat);
  const occurredAt = heartbeatAt ?? startedAt;
  if (!startedAt || !occurredAt || (status !== 'active' && Date.parse(occurredAt) < cutoff)) return;
  const row: LiveSession = {
    provider, sessionId: `fleet:${id}`, startedAt, status,
    source: provider === 'shell' ? 'shell' : 'fleet',
    last: { kind, occurredAt, sourceEvent },
  };
  if (heartbeatAt) row.heartbeatAt = heartbeatAt;
  const projectLabel = projectName(record.cwd);
  if (projectLabel) row.projectLabel = projectLabel;
  const step = unsignedInteger(record.step);
  const total = unsignedInteger(record.total);
  if (step !== undefined && (step > 0 || total)) row.progress = total ? { step, total } : { step };
  return row;
}

function fleetTime(value: unknown): string | undefined {
  // The installed Fleet writer uses Unix seconds in both started and beat.
  const seconds = unsignedInteger(value);
  if (seconds && seconds <= 8_640_000_000_000) return new Date(seconds * 1000).toISOString();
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
