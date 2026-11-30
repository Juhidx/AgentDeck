import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { errorCode, fingerprint, hash, json, readSnapshot, renameWithRetry, RuntimeError, writeAtomically } from './files';
import { withFileLock } from './locks';
import { agentDeckHome } from './paths';

export interface RuntimeInstallation {
  version: string;
  release: string;
  node: string;
}

const sourceRoot = resolve(__dirname, '..', '..');
const bundledLauncherPath = join('dist', 'runtime', 'launcher.js');
const releaseGracePeriod = 7 * 24 * 60 * 60 * 1000;

export function launcherPath(home = agentDeckHome()): string {
  return join(home, 'launcher.cjs');
}

export async function installedRuntime(home = agentDeckHome()): Promise<RuntimeInstallation | null> {
  try {
    const pointer: unknown = JSON.parse(await readFile(join(home, 'runtime', 'current.json'), 'utf8'));
    if (!isRuntimeInstallation(pointer)) throw new RuntimeError('The installed AgentDeck runtime pointer is invalid.');
    return pointer;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

function isRuntimeInstallation(value: unknown): value is RuntimeInstallation {
  const candidate = value as Partial<RuntimeInstallation> | null;
  return !!candidate && typeof candidate.version === 'string' && typeof candidate.node === 'string' &&
    isAbsolute(candidate.node) && typeof candidate.release === 'string' && /^[a-f0-9]{64}$/.test(candidate.release);
}

export async function installRuntime(node: string, home = agentDeckHome(), onlyUpgrade = false): Promise<RuntimeInstallation> {
  if (!isAbsolute(node) || !/^(node|nodejs)(\.exe)?$/i.test(basename(node))) {
    throw new RuntimeError('Runtime installation requires a standalone Node.js executable.');
  }
  await access(node, constants.X_OK);

  const version = await bundledVersion();
  const bundle = await readBundle();
  const release = hash(json([version, ...bundle.map(([path, content]) => [path, hash(content)])]));
  const launcherContent = bundle.find(([path]) => path === bundledLauncherPath)?.[1];
  if (!launcherContent) throw new RuntimeError('The packaged AgentDeck launcher is missing.');
  const runtime = join(home, 'runtime');
  const releases = join(runtime, 'releases');
  const destination = join(releases, release);
  const launcher = launcherPath(home);
  const launcherHash = hash(launcherContent);
  if (onlyUpgrade) {
    const active = await installedRuntime(home);
    if (active?.release === release && fingerprint(await readSnapshot(launcher)) === launcherHash && !(await isMissing(destination))) return active;
  }

  return withFileLock(join(runtime, 'install.lock'), async () => {
    const active = await installedRuntime(home);
    if (active && onlyUpgrade && compareVersions(version, active.version) < 0) return active;
    // Keep the executable in registered commands stable while that executable is available.
    const installedNode = active && !(await isMissing(active.node)) ? active.node : node;
    const installation = { version, release, node: installedNode };
    await mkdir(releases, { recursive: true, mode: 0o700 });
    await publishRelease(destination, bundle, version);

    const previousLauncher = await readSnapshot(launcher);
    if (fingerprint(previousLauncher) !== launcherHash) {
      await writeAtomically(launcher, launcherContent, { mode: previousLauncher.mode, createOnly: previousLauncher.content === null });
    }
    if (active?.release !== release || active.node !== installedNode) {
      await writeAtomically(join(runtime, 'current.json'), json(installation));
    }
    await pruneReleases(releases, new Set([release, active?.release])).catch(() => undefined);
    return installation;
  });
}

async function readBundle(): Promise<Array<[string, Buffer]>> {
  const license = await isMissing(join(sourceRoot, 'LICENSE')) ? 'LICENSE.txt' : 'LICENSE';
  return [
    ['LICENSE', await readFile(join(sourceRoot, license))],
    ...await readScripts(join('dist', 'runtime')),
    ...await readScripts(join('dist', 'shared')),
  ];
}

async function readScripts(base: string): Promise<Array<[string, Buffer]>> {
  const files: Array<[string, Buffer]> = [];
  const entries = await readdir(join(sourceRoot, base), { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const path = join(base, entry.name);
    if (entry.isDirectory()) files.push(...await readScripts(path));
    if (entry.isFile() && (entry.name.endsWith('.js') || entry.name === 'LICENSE')) {
      files.push([path, await readFile(join(sourceRoot, path))]);
    }
  }
  return files;
}

async function publishRelease(destination: string, files: Array<[string, Buffer]>, version: string): Promise<void> {
  if (!(await isMissing(destination))) return;
  const stage = await mkdtemp(join(dirname(destination), '.staged-'));
  try {
    for (const [path, content] of files) {
      await mkdir(dirname(join(stage, path)), { recursive: true, mode: 0o700 });
      await writeFile(join(stage, path), content, { mode: 0o600 });
    }
    await writeFile(join(stage, 'package.json'), json({ version }), { mode: 0o600 });
    await renameWithRetry(stage, destination);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function pruneReleases(directory: string, keep: Set<string | undefined>): Promise<void> {
  const cutoff = Date.now() - releaseGracePeriod;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name) || keep.has(entry.name)) continue;
    const path = resolve(directory, entry.name);
    if (dirname(path) !== resolve(directory) || path === sourceRoot) continue;
    const info = await lstat(path).catch(() => undefined);
    if (info?.isDirectory() && info.mtimeMs < cutoff) await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function isMissing(path: string): Promise<boolean> {
  try {
    await access(path);
    return false;
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    return true;
  }
}

export async function syncInstalledRuntime(): Promise<void> {
  const active = await installedRuntime();
  if (!active) return;
  const bundled = await bundledVersion();
  // Older editor windows can still activate after another window installed a newer release.
  if (compareVersions(bundled, active.version) >= 0) await installRuntime(active.node, agentDeckHome(), true);
}

async function bundledVersion(): Promise<string> {
  const { version } = JSON.parse(await readFile(join(sourceRoot, 'package.json'), 'utf8')) as { version: string };
  return version;
}

function compareVersions(left: string, right: string): number {
  const [leftCore = '', leftPre = ''] = left.split('+', 1)[0]!.split(/-(.*)/s);
  const [rightCore = '', rightPre = ''] = right.split('+', 1)[0]!.split(/-(.*)/s);
  const order = leftCore.localeCompare(rightCore, 'en', { numeric: true });
  if (order !== 0) return order;
  if (!leftPre || !rightPre) return Number(!leftPre) - Number(!rightPre);
  return leftPre.localeCompare(rightPre, 'en', { numeric: true });
}
