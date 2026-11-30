import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { errorCode, writeAtomically } from './files';
import { agentDeckHome } from './paths';

const maxFocusAge = 10_000;

export class EditorFocusLease {
  private readonly name = `${process.pid}-${randomUUID()}.focus`;
  private readonly directory: string;
  private wroteMarker = false;

  constructor(home = agentDeckHome()) {
    this.directory = join(home, 'editor-focus');
  }

  async renew(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeAtomically(join(this.directory, this.name), '');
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
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) continue;
    const path = join(directory, entry.name);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isFile()) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (errorCode(error) === 'ESRCH') {
        await unlink(path).catch(() => undefined);
        continue;
      }
      if (errorCode(error) !== 'EPERM') continue;
    }
    const age = now - Math.floor(info.mtimeMs);
    if (age >= 0 && age <= maxFocusAge) focused = true;
  }
  return focused;
}
