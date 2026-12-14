import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AgentEvent, subagentLifecycleEvent } from '../shared/events';
import { errorCode, fileStamp, hash, ignoreMissing, ignoreMissingOrTransient, json, readBoundedFile, statStamp, writeAtomically } from './files';
import { withFileLock } from './locks';
import { agentDeckHome } from './paths';
import { pruneStoredSessions, storeSessionEvent } from './session-store';
import { activityRetentionMs, parseStoredEvent } from './stored-event';

const maxStoredEvents = 1000;
const cleanupInterval = 30_000;

interface EventFile {
  path: string;
  modifiedAt: number;
  stamp: string;
}

export class SessionEventFallback {
  private readonly directory: string;
  private readonly home: string;
  private listedStamp: string | undefined;
  private files: EventFile[] = [];
  private readonly decoded = new Map<string, { event: AgentEvent | undefined; stamp: string }>();

  constructor(home: string) {
    this.home = home;
    this.directory = join(home, 'events');
  }

  async read(projected: ReadonlySet<string>): Promise<AgentEvent[]> {
    const cutoff = Date.now() - activityRetentionMs;
    const stamp = await this.changeStamp();
    if (stamp !== this.listedStamp) {
      // Event filenames are immutable while present. Only stat new arrivals
      // and read each complete record once across Live polls.
      const known = new Map(this.files.filter(file => file.modifiedAt >= cutoff).map(file => [file.path, file]));
      let files = await eventFiles(this.directory, known);
      let listedStamp = stamp;
      if (files.length && await maintainEvents(this.directory).catch(() => true)) {
        // Capture the post-cleanup stamp before scanning so concurrent writes
        // that occur during the scan still invalidate the next read.
        listedStamp = await this.changeStamp();
        files = await eventFiles(this.directory, new Map(files.map(file => [file.path, file])));
      }
      this.files = files.slice(0, maxStoredEvents);
      this.listedStamp = listedStamp;
      const retained = new Set(this.files.map(file => file.path));
      for (const path of this.decoded.keys()) {
        if (!retained.has(path)) this.decoded.delete(path);
      }
    }

    const fallback: AgentEvent[] = [];
    let read = 0;
    for (const file of this.files) {
      if (file.modifiedAt < cutoff || read >= 300) break;
      const cached = this.decoded.get(file.path);
      if (cached && (!cached.event || !projected.has(eventSessionKey(cached.event)))) {
        const info = await lstat(file.path).catch(ignoreMissingOrTransient);
        if (!info?.isFile()) continue;
        file.stamp = statStamp(info);
      }
      const record = cached?.stamp === file.stamp ? cached :
        await readEventFile(file.path).then(event => ({ event, stamp: file.stamp })).catch(() => undefined);
      if (!record) continue;
      this.decoded.set(file.path, record);
      const { event } = record;
      if (!event) continue;
      read++;
      if (!projected.has(eventSessionKey(event))) fallback.push(event);
    }
    return fallback;
  }

  private async changeStamp(): Promise<string> {
    return JSON.stringify(await Promise.all([fileStamp(this.directory), activityChangeStamp(this.home)]));
  }
}

function eventSessionKey(event: AgentEvent): string {
  return `${event.provider}:${event.sessionId}`;
}

export function eventChangePath(home = agentDeckHome()): string {
  return join(home, 'events', '.seq');
}

export async function activityChangeStamp(home = agentDeckHome()): Promise<string> {
  try {
    const { bytes } = await readBoundedFile(eventChangePath(home), { maxBytes: 256, whole: true });
    return bytes.toString('utf8');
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

async function eventFiles(directory: string, known?: ReadonlyMap<string, EventFile>): Promise<EventFile[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  });
  const names = entries.filter(entry => entry.isFile() && /^[a-f0-9-]{36,64}\.json$/.test(entry.name));
  const files: EventFile[] = [];
  for (let index = 0; index < names.length; index += 32) {
    const batch = await Promise.all(names.slice(index, index + 32).map(async entry => {
      const path = join(directory, entry.name);
      const previous = known?.get(path);
      if (previous) return previous;
      const info = await lstat(path).catch(ignoreMissingOrTransient);
      if (info?.isFile()) return { path, modifiedAt: info.mtimeMs, stamp: statStamp(info) };
    }));
    files.push(...batch.filter(file => file !== undefined));
  }
  return files.sort((left, right) => right.modifiedAt - left.modifiedAt);
}

async function maintainEvents(directory: string, knownFiles?: EventFile[]): Promise<boolean> {
  const stamp = join(directory, '.retention');
  if (!(await cleanupDue(stamp))) return false;
  return withFileLock(`${stamp}.lock`, async () => {
    if (!(await cleanupDue(stamp))) return false;
    const cutoff = Date.now() - activityRetentionMs;
    const files = knownFiles ?? await eventFiles(directory);
    for (const [index, file] of files.entries()) {
      if (index >= maxStoredEvents || file.modifiedAt < cutoff) await unlink(file.path).catch(ignoreMissing);
    }
    const home = dirname(directory);
    const tempDir = join(home, '.tmp');
    await pruneStoredSessions(home, cutoff);
    await mkdir(tempDir, { recursive: true, mode: 0o700 });
    await writeAtomically(stamp, '', { tempDir, sync: false });
    return true;
  });
}

async function cleanupDue(stamp: string): Promise<boolean> {
  const info = await lstat(stamp).catch(ignoreMissing);
  return !info || Date.now() - info.mtimeMs >= cleanupInterval;
}

async function readEventFile(path: string): Promise<AgentEvent | undefined> {
  const { bytes } = await readBoundedFile(path, { maxBytes: 64 * 1024, whole: true });
  try {
    return parseStoredEvent(JSON.parse(bytes.toString('utf8')));
  } catch {
    // Older runtimes can leave a malformed or partially written record.
  }
}

function readEvent(path: string): Promise<AgentEvent | undefined> {
  return readEventFile(path).catch(() => undefined);
}
