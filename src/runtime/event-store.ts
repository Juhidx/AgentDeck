import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { AgentEvent, subagentLifecycleEvent } from '../shared/events';
import { errorCode, hash, json, object, writeAtomically } from './files';
import { withFileLock } from './locks';
import { agentDeckHome } from './paths';

const maxEventAge = 7 * 24 * 60 * 60 * 1000;
const maxStoredEvents = 1000;
const cleanupInterval = 30_000;

interface EventFile {
  path: string;
  modifiedAt: number;
}

export function eventChangePath(home = agentDeckHome()): string {
  return join(home, 'events', '.seq');
}

export async function storeEvent(event: AgentEvent, home = agentDeckHome()): Promise<void> {
  const paths = join(home, 'events');
  const tempDir = join(home, '.tmp');
  const isToolEvent = ['posttooluse', 'posttoolusefailure', 'permissionrequest', 'permissionresult'].includes(event.sourceEvent.toLowerCase());
  const lifecycleParent = !isToolEvent && subagentLifecycleEvent(event) ? event.parentSessionId : undefined;
  const hasStrongIdentity = isToolEvent ? !!event.toolCallId : !!event.turnId || !!lifecycleParent;
  const identity = hasStrongIdentity
    ? hash(json([event.provider, event.sessionId, event.parentSessionId, event.sourceEvent,
      event.kind, isToolEvent ? event.toolCallId : lifecycleParent ? undefined : event.turnId]))
    : randomUUID();
  const file = join(paths, `${identity}.json`);
  await Promise.all([paths, tempDir].map(directory => mkdir(directory, { recursive: true, mode: 0o700 })));
  try {
    await writeAtomically(file, json(event), { createOnly: true, tempDir });
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
    return;
  }
  // Readers compare opaque tokens, so concurrent publishers need no shared counter or lock.
  await writeAtomically(eventChangePath(home), `${Date.now()}-${randomUUID()}`, { tempDir });
  await maintainEvents(paths).catch(() => undefined);
}

export async function recentEvents(home = agentDeckHome(), limit = 50): Promise<AgentEvent[]> {
  const directory = join(home, 'events');
  const files = await eventFiles(directory);
  if (files.length > 0) await maintainEvents(directory, files).catch(() => undefined);
  const cutoff = Date.now() - maxEventAge;
  const recent: AgentEvent[] = [];
  for (const file of files.slice(0, maxStoredEvents)) {
    if (file.modifiedAt < cutoff || recent.length === limit) break;
    const event = await readEvent(file.path);
    if (event) recent.push(event);
  }
  return recent.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt));
}

async function eventFiles(directory: string): Promise<EventFile[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  });
  const names = entries.filter(entry => entry.isFile() && /^[a-f0-9-]{36,64}\.json$/.test(entry.name));
  const files: EventFile[] = [];
  for (let index = 0; index < names.length; index += 32) {
    const batch = await Promise.all(names.slice(index, index + 32).map(async entry => {
      const path = join(directory, entry.name);
      const info = await lstat(path).catch(() => undefined);
      if (info?.isFile()) return { path, modifiedAt: info.mtimeMs };
    }));
    files.push(...batch.filter(file => file !== undefined));
  }
  return files.sort((left, right) => right.modifiedAt - left.modifiedAt);
}

async function maintainEvents(directory: string, knownFiles?: EventFile[]): Promise<void> {
  const stamp = join(directory, '.retention');
  if (!(await cleanupDue(stamp))) return;
  await withFileLock(`${stamp}.lock`, async () => {
    if (!(await cleanupDue(stamp))) return;
    const cutoff = Date.now() - maxEventAge;
    const files = knownFiles ?? await eventFiles(directory);
    for (const [index, file] of files.entries()) {
      if (index >= maxStoredEvents || file.modifiedAt < cutoff) await unlink(file.path).catch(() => undefined);
    }
    await writeAtomically(stamp, '');
  });
}

async function cleanupDue(stamp: string): Promise<boolean> {
  const info = await lstat(stamp).catch(() => undefined);
  return !info || Date.now() - info.mtimeMs >= cleanupInterval;
}

async function readEvent(path: string): Promise<AgentEvent | undefined> {
  try {
    const value = object(JSON.parse(await readFile(path, 'utf8')));
    if (value && typeof value.provider === 'string' && typeof value.kind === 'string' &&
      typeof value.sourceEvent === 'string' && typeof value.sessionId === 'string' &&
      typeof value.occurredAt === 'string' && Number.isFinite(Date.parse(value.occurredAt))) {
      const event: AgentEvent = {
        provider: value.provider as AgentEvent['provider'], kind: value.kind as AgentEvent['kind'],
        sourceEvent: value.sourceEvent, sessionId: value.sessionId, occurredAt: value.occurredAt,
      };
      if (typeof value.turnId === 'string') event.turnId = value.turnId;
      if (typeof value.toolCallId === 'string') event.toolCallId = value.toolCallId;
      if (typeof value.parentSessionId === 'string') event.parentSessionId = value.parentSessionId;
      return event;
    }
  } catch {
    // A record may be malformed, partially written, or already removed by another process.
  }
}
