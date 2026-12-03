import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AgentEvent, subagentLifecycleEvent } from '../shared/events';
import { errorCode, fileStamp, hash, json, writeAtomically } from './files';
import { withFileLock } from './locks';
import { agentDeckHome } from './paths';
import { pruneStoredSessions, storeSessionEvent } from './session-store';
import { activityRetentionMs, parseStoredEvent } from './stored-event';

const maxStoredEvents = 1000;
const cleanupInterval = 30_000;

interface EventFile {
  path: string;
  modifiedAt: number;
}

export function eventChangePath(home = agentDeckHome()): string {
  return join(home, 'events', '.seq');
}

export async function activityChangeStamp(home = agentDeckHome()): Promise<string> {
  try {
    return await readFile(eventChangePath(home), 'utf8');
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    // Older runtimes have no change token until they publish another event.
    return await fileStamp(join(home, 'events')) ?? 'missing';
  }
}

export async function storeEvent(event: AgentEvent, home = agentDeckHome()): Promise<void> {
  const paths = join(home, 'events');
  const tempDir = join(home, '.tmp');
  const isToolEvent = ['preinvocation', 'posttooluse', 'posttoolusefailure', 'permissionrequest', 'permissionresult']
    .includes(event.sourceEvent.toLowerCase());
  const lifecycleParent = !isToolEvent && subagentLifecycleEvent(event) ? event.parentSessionId : undefined;
  const identityKey = isToolEvent ? event.toolCallId : event.turnId ?? event.dedupeId;
  const identity = identityKey || lifecycleParent
    ? hash(json([event.provider, event.sessionId, event.parentSessionId, event.sourceEvent,
      event.kind, lifecycleParent ? undefined : identityKey]))
    : randomUUID();
  const file = join(paths, `${identity}.json`);
  const { projectLabel: _projectLabel, accountLabel: _accountLabel, ...activity } = event;
  await Promise.all([paths, tempDir].map(directory => mkdir(directory, { recursive: true, mode: 0o700 })));
  try {
    await writeAtomically(file, json(activity), { createOnly: true, tempDir, sync: false });
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
    return;
  }
  await storeSessionEvent(event, home);
  await publishActivityChange(home, tempDir);
  await maintainEvents(paths).catch(() => undefined);
}

export async function publishActivityChange(home: string, preparedTempDir?: string): Promise<void> {
  const path = eventChangePath(home);
  const tempDir = preparedTempDir ?? join(home, '.tmp');
  if (!preparedTempDir) {
    await Promise.all([dirname(path), tempDir].map(directory => mkdir(directory, { recursive: true, mode: 0o700 })));
  }
  // Readers compare opaque tokens, so concurrent publishers need no shared counter or lock.
  await writeAtomically(path, `${Date.now()}-${randomUUID()}`, { tempDir, sync: false });
}

export async function recentEvents(home = agentDeckHome(), limit = 50, { maintain = true } = {}): Promise<AgentEvent[]> {
  const directory = join(home, 'events');
  const files = await eventFiles(directory);
  if (maintain && files.length > 0) await maintainEvents(directory, files).catch(() => undefined);
  const cutoff = Date.now() - activityRetentionMs;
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
    const cutoff = Date.now() - activityRetentionMs;
    const files = knownFiles ?? await eventFiles(directory);
    for (const [index, file] of files.entries()) {
      if (index >= maxStoredEvents || file.modifiedAt < cutoff) await unlink(file.path).catch(() => undefined);
    }
    const home = dirname(directory);
    const tempDir = join(home, '.tmp');
    await pruneStoredSessions(home, cutoff);
    await mkdir(tempDir, { recursive: true, mode: 0o700 });
    await writeAtomically(stamp, '', { tempDir, sync: false });
  });
}

async function cleanupDue(stamp: string): Promise<boolean> {
  const info = await lstat(stamp).catch(() => undefined);
  return !info || Date.now() - info.mtimeMs >= cleanupInterval;
}

async function readEvent(path: string): Promise<AgentEvent | undefined> {
  try {
    return parseStoredEvent(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    // A record may be malformed, partially written, or already removed by another process.
  }
}
