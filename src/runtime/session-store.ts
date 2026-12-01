import { lstat, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { AgentEvent } from '../shared/events';
import { errorCode, hash, json, writeAtomically } from './files';
import { LockBusyError, withFileLock } from './locks';
import { activityRetentionMs, parseStoredEvent } from './stored-event';

const controlHistoryLimit = 48;
const toolHistoryLimit = 16;

function sessionPath(event: Pick<AgentEvent, 'provider' | 'sessionId'>, home: string): string {
  return join(home, 'sessions', `${hash(`${event.provider}:${event.sessionId}`)}.json`);
}

export async function storeSessionEvent(event: AgentEvent, home: string): Promise<void> {
  const path = sessionPath(event, home);
  for (let attempt = 0; ; attempt++) {
    try {
      await withFileLock(`${path}.lock`, async () => {
        const events = await readSessionFile(path);
        events.push(event);
        events.sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));
        const controls = events.filter(entry => !isToolActivity(entry));
        const tools = events.filter(isToolActivity).slice(-toolHistoryLimit);
        const latestControls = controls.slice(-controlHistoryLimit);
        // Keep the session start even after many turns. Tool chatter has a separate budget.
        const sessionStart = controls.filter(entry => entry.kind === 'session.started').at(-1);
        if (sessionStart && !latestControls.includes(sessionStart)) latestControls.unshift(sessionStart);
        await writeAtomically(path, json([...latestControls, ...tools]));
      });
      return;
    } catch (error) {
      if (!(error instanceof LockBusyError) || attempt >= 12) throw error;
      await setTimeout(12 + attempt * 5 + Math.floor(Math.random() * 10));
    }
  }
}

function isToolActivity(event: AgentEvent): boolean {
  return /^posttooluse(?:failure)?$/i.test(event.sourceEvent);
}

export async function readSessionEvents(event: Pick<AgentEvent, 'provider' | 'sessionId'>, home: string): Promise<AgentEvent[]> {
  return readSessionFile(sessionPath(event, home));
}

export async function readStoredSessions(home: string): Promise<AgentEvent[]> {
  const paths = await sessionFiles(home);
  const events: AgentEvent[] = [];
  const cutoff = Date.now() - activityRetentionMs;
  for (let index = 0; index < paths.length; index += 32) {
    const batch = await Promise.all(paths.slice(index, index + 32).map(async path => {
      const info = await lstat(path).catch(() => undefined);
      if (!info?.isFile() || info.mtimeMs < cutoff) return [];
      return readSessionFile(path).catch(() => []);
    }));
    events.push(...batch.flat());
  }
  return events;
}

export async function pruneStoredSessions(home: string, cutoff: number): Promise<void> {
  for (const path of await sessionFiles(home)) {
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isFile() || info.mtimeMs >= cutoff) continue;
    await withFileLock(`${path}.lock`, async () => {
      const current = await lstat(path).catch(() => undefined);
      if (current?.isFile() && current.mtimeMs < cutoff) await unlink(path);
    }).catch(() => undefined);
  }
}

async function sessionFiles(home: string): Promise<string[]> {
  const directory = join(home, 'sessions');
  try {
    return (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isFile() && /^[a-f0-9]{64}\.json$/.test(entry.name))
      .map(entry => join(directory, entry.name));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
}

async function readSessionFile(path: string): Promise<AgentEvent[]> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (Array.isArray(value)) return value.map(parseStoredEvent).filter(event => event !== undefined);
  } catch (error) {
    if (!(error instanceof SyntaxError) && errorCode(error) !== 'ENOENT') throw error;
  }
  return [];
}
