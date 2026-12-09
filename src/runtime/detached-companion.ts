import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { runtimeChildEnv } from './child-environment';
import { installedRuntime, launcherPath } from './install';

type DetachedCommand = ['deliver-alert', id: string] | ['watch-quota-resets'];

export class DetachedCompanionLauncher {
  constructor(
    private readonly loadRuntime = installedRuntime,
    private readonly checkLauncher: (path: string) => Promise<void> = access,
    private readonly spawnChild: (node: string, args: string[], options: SpawnOptions) => ChildProcess = spawn,
  ) {}

  async launch(home: string, command: DetachedCommand): Promise<boolean> {
    const runtime = await this.loadRuntime(home);
    if (!runtime) return false;
    const launcher = launcherPath(home);
    await this.checkLauncher(launcher);
    const child = this.spawnChild(runtime.node, [launcher, ...command], {
      detached: true, stdio: 'ignore', windowsHide: true, cwd: tmpdir(), env: runtimeChildEnv(home),
    });
    await once(child, 'spawn');
    child.unref();
    return true;
  }
}

export const detachedCompanion = new DetachedCompanionLauncher();
