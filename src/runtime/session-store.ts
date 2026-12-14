import { lstat, readdir, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { AgentEvent, isPromptEvent } from '../shared/events';
import { LiveSession } from '../shared/sessions';
import { errorCode, FileReplacedError, hash, json, object, readBoundedFile, statStamp, writeAtomically } from './files';
import { withFileLock } from './locks';
import { FileReadCache } from './read-cache';
import { activityRetentionMs, parseStoredEvent } from './stored-event';

const controlHistoryLimit = 48;
const toolHistoryLimit = 16;
const maxStoredSessions = 1000;
const storedSessionCache = new FileReadCache<StoredSession>(maxStoredSessions);

type SessionIdentity = Pick<LiveSession, 'provider' | 'sessionId'>;

interface Dismissal {
  dismissedAt: string;
  through: string;
}

interface StoredSession {
  events: AgentEvent[];
  dismissal?: Dismissal;
}

function sessionFile(session: SessionIdentity): string {
  return `${hash(`${session.provider}:${session.sessionId}`)}.json`;
}

function sessionPath(session: SessionIdentity, home: string): string {
  return join(home, 'sessions', sessionFile(session));
}

export async function storeSessionEvent(event: AgentEvent, home: string): Promise<void> {
  await updateSession(sessionPath(event, home), state => {
    const events = [...state.events, event].sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));
    const controls = events.filter(entry => !isToolActivity(entry));
    const tools = events.filter(isToolActivity).slice(-toolHistoryLimit);
    const latestControls = controls.slice(-controlHistoryLimit);
    // Keep the session start even after many turns. Tool chatter has a separate budget.
    const sessionStart = controls.filter(entry => entry.kind === 'session.started').at(-1);
    if (sessionStart && !latestControls.includes(sessionStart)) latestControls.unshift(sessionStart);
    return { ...state, events: [...latestControls, ...tools]
      .sort((left, right) => left.occurredAt.localeCompare(right.occurredAt)) };
  });
}

export async function storeSessionDismissal(row: LiveSession, home: string): Promise<void> {
  await updateSession(sessionPath(row, home), state => {
    const through = row.turnStartedAt && row.turnStartedAt > row.last.occurredAt ? row.turnStartedAt : row.last.occurredAt;
    if (state.dismissal && state.dismissal.through >= through) return;
    return { ...state, dismissal: { dismissedAt: new Date().toISOString(), through } };
  });
}

export async function clearSessionDismissal(row: SessionIdentity, dismissal: Dismissal, home: string): Promise<void> {
  await updateSession(sessionPath(row, home), state => {
    if (state.dismissal?.dismissedAt === dismissal.dismissedAt && state.dismissal.through === dismissal.through) {
      return { events: state.events };
    }
  });
}

async function updateSession(path: string, update: (state: StoredSession) => StoredSession | undefined): Promise<void> {
  await withFileLock(`${path}.lock`, async () => {
    const state = update(await readSessionFile(path));
    if (state) await writeAtomically(path, json(state.dismissal ? state : state.events), { sync: state.dismissal !== undefined });
  }, { retries: 12, baseDelayMs: 12, maxDelayMs: 65 });
}

function isToolActivity(event: AgentEvent): boolean {
  return /^posttooluse(?:failure)?$/i.test(event.sourceEvent) ||
    (event.sourceEvent === 'PreInvocation' && !isPromptEvent(event));
}

export async function readSessionEvents(event: Pick<AgentEvent, 'provider' | 'sessionId'>, home: string): Promise<AgentEvent[]> {
  const path = sessionPath(event, home);
  for (let attempt = 0; ; attempt++) {
    try {
      return (await readSessionFile(path)).events;
    } catch (error) {
      // Another hook can atomically replace the timeline between lstat and open.
      if (!(error instanceof FileReplacedError) || attempt >= 2) throw error;
    }
  }
}

export async function readStoredSessions(home: string): Promise<{
  events: AgentEvent[];
  dismissalFor: (row: SessionIdentity) => Dismissal | undefined;
}> {
  const cutoff = Date.now() - activityRetentionMs;
  const files = (await sessionFiles(home)).filter(file => file.modifiedAt >= cutoff).slice(0, maxStoredSessions);
  const events: AgentEvent[] = [];
  const dismissals = new Map<string, Dismissal>();
  for (let index = 0; index < files.length; index += 32) {
    const batch = await Promise.all(files.slice(index, index + 32).map(async ({ path, stamp }) => {
      const state = await storedSessionCache.read(path, () => readSessionFile(path), stamp).catch(() => undefined);
      if (state) return { filename: basename(path), state };
    }));
    for (const entry of batch) {
      if (!entry) continue;
      const { events: sessionEvents, dismissal } = entry.state;
      events.push(...sessionEvents);
      if (dismissal && Date.parse(dismissal.dismissedAt) >= cutoff) {
        dismissals.set(entry.filename, dismissal);
      }
    }
  }
  return { events, dismissalFor: row => dismissals.get(sessionFile(row)) };
}

export async function pruneStoredSessions(home: string, cutoff: number): Promise<void> {
  for (const [index, { path, modifiedAt, stamp }] of (await sessionFiles(home)).entries()) {
    if (index < maxStoredSessions && modifiedAt >= cutoff) continue;
    await withFileLock(`${path}.lock`, async () => {
      const current = await lstat(path).catch(() => undefined);
      if (current?.isFile() && statStamp(current) === stamp) await unlink(path);
    }).catch(() => undefined);
  }
}

async function sessionFiles(home: string): Promise<{ path: string; modifiedAt: number; stamp: string }[]> {
  const directory = join(home, 'sessions');
  try {
    const entries = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isFile() && /^[a-f0-9]{64}\.json$/.test(entry.name));
    const files: { path: string; modifiedAt: number; stamp: string }[] = [];
    for (let index = 0; index < entries.length; index += 32) {
      const batch = await Promise.all(entries.slice(index, index + 32).map(async entry => {
        const path = join(directory, entry.name);
        const info = await lstat(path).catch(() => undefined);
        if (info?.isFile()) return { path, modifiedAt: info.mtimeMs, stamp: statStamp(info) };
      }));
      files.push(...batch.filter(file => file !== undefined));
    }
    return files.sort((left, right) => right.modifiedAt - left.modifiedAt || left.path.localeCompare(right.path));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
}

async function readSessionFile(path: string): Promise<StoredSession> {
  try {
    const { bytes } = await readBoundedFile(path, { maxBytes: 2 * 1024 * 1024, whole: true });
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    // Older session files contain the event array directly.
    const document = object(value);
    const records: unknown = Array.isArray(value) ? value : document?.events;
    const events = Array.isArray(records) ? records.map(parseStoredEvent).filter(event => event !== undefined) : [];
    const dismissal = object(document?.dismissal);
    const dismissedAt = dismissal?.dismissedAt;
    const through = dismissal?.through;
    if (typeof dismissedAt === 'string' && Number.isFinite(Date.parse(dismissedAt)) &&
        typeof through === 'string' && Number.isFinite(Date.parse(through))) {
      return { events, dismissal: { dismissedAt, through } };
    }
    return { events };
  } catch (error) {
    if (!(error instanceof SyntaxError) && errorCode(error) !== 'ENOENT') throw error;
  }
  return { events: [] };
}
