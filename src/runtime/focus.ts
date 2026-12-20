import { randomUUID } from 'node:crypto';
import { type FSWatcher, unwatchFile, watch, watchFile } from 'node:fs';
import { lstat, mkdir, readdir, unlink, utimes } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { errorCode, writeAtomically } from './files';
import { agentDeckHome } from './paths';
import { isProcessId, processStatus } from './processes';

const maxFocusAge = 10_000;
const fallbackSettingsPollMs = 15_000;

export function watchFocusSettings(path: string, onChange: () => void): () => void {
  const directory = dirname(path);
  const target = basename(path);
  const expected = process.platform === 'win32' ? target.toLowerCase() : target;
  let closed = false;
  let watcher: FSWatcher | undefined;
  let fallbackActive = false;
  const startFallback = () => {
    if (closed || fallbackActive) return;
    fallbackActive = true;
    // Fallback for missing parent directories or filesystems without directory change notifications.
    watchFile(path, { persistent: false, interval: fallbackSettingsPollMs }, onChange);
  };
  try {
    // Watching the parent directory avoids idle stat polling while following atomic replacements and first creation.
    watcher = watch(directory, { persistent: false }, (_eventType, filename) => {
      if (closed) return;
      if (filename !== null && filename !== undefined) {
        const name = process.platform === 'win32' ? filename.toString().toLowerCase() : filename.toString();
        if (name !== expected) return;
      }
      onChange();
    });
    watcher.on('error', () => {
      try { watcher?.close(); } catch { /* ignore close errors */ }
      watcher = undefined;
      startFallback();
    });
  } catch {
    startFallback();
  }
  return () => {
    if (closed) return;
    closed = true;
    if (watcher) {
      try { watcher.close(); } catch { /* ignore close errors */ }
      watcher = undefined;
    }
    if (fallbackActive) {
      unwatchFile(path, onChange);
      fallbackActive = false;
    }
  };
}

export class EditorFocusLease {
  private readonly name = `${process.pid}-${randomUUID()}.focus`;
  private readonly directory: string;
  private wroteMarker = false;

  constructor(home = agentDeckHome()) {
    this.directory = join(home, 'editor-focus');
  }

  async renew(): Promise<void> {
    const marker = join(this.directory, this.name);
    if (this.wroteMarker) {
      const now = new Date();
      try {
        await utimes(marker, now, now);
        return;
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeAtomically(marker, '');
    this.wroteMarker = true;
  }

  async clear(): Promise<void> {
    if (!this.wroteMarker) return;
    await unlink(join(this.directory, this.name)).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    this.wroteMarker = false;
  }
}

export async function hasFocusedEditor(home = agentDeckHome(), now = Date.now()): Promise<boolean> {
  const directory = join(home, 'editor-focus');
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  let focused = false;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = /^(\d+)-[a-f\d-]{36}\.focus$/.exec(entry.name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!isProcessId(pid)) continue;
    const path = join(directory, entry.name);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isFile()) continue;
    const status = processStatus(pid);
    if (status === 'exited') {
      await unlink(path).catch(() => undefined);
      continue;
    }
    if (status === 'unknown') continue;
    const age = now - Math.floor(info.mtimeMs);
    if (age >= -2000 && age <= maxFocusAge) focused = true;
  }
  return focused;
}
