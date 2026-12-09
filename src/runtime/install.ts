import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { maintainCodexLoginProfiles } from './accounts/codex-login-profiles';
import { atomicTempName, recursiveCleanup, sweepStaleArtifacts } from './artifact-cleanup';
import { runtimeChildEnv } from './child-environment';
import { pathDirectories } from './executables';
import { errorCode, fingerprint, hash, json, readSnapshot, renameWithRetry, RuntimeError, writeAtomically } from './files';
import { CorruptJsonStateError, readJsonState } from './json-state';
import { withFileLock } from './locks';
import { agentDeckHome, runtimeDistributionDirectory } from './paths';

export interface RuntimeInstallation {
  version: string;
  release: string;
  node: string;
}

const sourceRoot = resolve(runtimeDistributionDirectory, '..', '..');
const bundledLauncherPath = join('dist', 'runtime', 'launcher.js');
const releaseGracePeriod = 7 * 24 * 60 * 60 * 1000;
const standaloneNodeName = /^(node|nodejs)(\.exe)?$/i;

export function launcherPath(home = agentDeckHome()): string {
  return join(home, 'launcher.cjs');
}

export async function installedRuntime(home = agentDeckHome()): Promise<RuntimeInstallation | null> {
  return readRuntimePointer(home);
}

export async function inspectCompanion() {
  try {
    const installed = await installedRuntime();
    if (!installed) return { state: 'not-installed' as const };
    const version = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-(?:alpha|beta|rc)(?:\.\d{1,5})?)?$/.test(installed.version)
      ? installed.version : 'unknown';
    const [node, launcher] = await Promise.all([
      access(installed.node, constants.X_OK).then(() => true, () => false),
      access(launcherPath(), constants.R_OK).then(() => true, () => false),
    ]);
    return { state: node && launcher ? 'installed' as const : 'incomplete' as const, version, node, launcher };
  } catch {
    return { state: 'unreadable' as const };
  }
}

async function readRuntimePointer(home: string, recover = false): Promise<RuntimeInstallation | null> {
  const parse = (value: unknown) => isRuntimeInstallation(value) ? value : undefined;
  return await readJsonState(join(home, 'runtime', 'current.json'), parse,
    'The installed AgentDeck runtime pointer is invalid. Run agentdeck runtime install to repair it.', recover) ?? null;
}

function missingOnCorruption(error: unknown): null {
  if (!(error instanceof CorruptJsonStateError)) throw error;
  return null;
}

function isRuntimeInstallation(value: unknown): value is RuntimeInstallation {
  const candidate = value as Partial<RuntimeInstallation> | null;
  return !!candidate && typeof candidate.version === 'string' && typeof candidate.node === 'string' &&
    isAbsolute(candidate.node) && standaloneNodeName.test(basename(candidate.node)) &&
    typeof candidate.release === 'string' && /^[a-f0-9]{64}$/.test(candidate.release);
}

export async function installRuntime(node: string, home = agentDeckHome(), onlyUpgrade = false): Promise<RuntimeInstallation> {
  if (!isAbsolute(node) || !standaloneNodeName.test(basename(node))) {
    throw new RuntimeError('Runtime installation requires a standalone Node.js executable.');
  }
  await access(node, constants.X_OK);
  if (!onlyUpgrade) await maintainCodexLoginProfiles(home);

  const version = await runtimeVersion();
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
    const active = await installedRuntime(home).catch(missingOnCorruption);
    if (active?.node === node && active.release === release &&
        fingerprint(await readSnapshot(launcher)) === launcherHash && !(await isMissing(destination))) return active;
  }

  return withFileLock(join(runtime, 'install.lock'), async () => {
    const active = await readRuntimePointer(home, true);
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
    // The install lock covers release stages and install writes. The event staging
    // directory can have concurrent publishers, so only sweep long-idle temp files.
    await Promise.all([
      sweepStaleArtifacts(releases, /^\.staged-[a-zA-Z0-9]{6}$/, 'directory'),
      ...[home, runtime, join(home, '.tmp'), join(home, 'diagnostics')]
        .map(directory => sweepStaleArtifacts(directory, atomicTempName, 'file')),
    ].map(cleanup => cleanup.catch(() => undefined)));
    await pruneReleases(releases, new Set([release, active?.release])).catch(() => undefined);
    return installation;
  }, { retries: 5, sweepStaging: true });
}

async function readBundle(): Promise<Array<[string, Buffer]>> {
  const license = await isMissing(join(sourceRoot, 'LICENSE')) ? 'LICENSE.txt' : 'LICENSE';
  return [
    ['LICENSE', await readFile(join(sourceRoot, license))],
    ['THIRD-PARTY-NOTICES.md', await readFile(join(sourceRoot, 'THIRD-PARTY-NOTICES.md'))],
    ...await readScripts(join('dist', 'runtime')),
    ...await readScripts(join('dist', 'shared')).catch(error => {
      // The VSIX CLI bundle already contains the shared modules.
      if (errorCode(error) === 'ENOENT') return [];
      throw error;
    }),
  ];
}

async function readScripts(base: string): Promise<Array<[string, Buffer]>> {
  const files: Array<[string, Buffer]> = [];
  const entries = await readdir(join(sourceRoot, base), { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const path = join(base, entry.name);
    if (entry.isDirectory()) files.push(...await readScripts(path));
    const supervisorSource = path === join('dist', 'runtime', 'relay', 'native', 'windows-job-supervisor.cs');
    if (entry.isFile() && (entry.name.endsWith('.js') || entry.name === 'LICENSE' || supervisorSource)) {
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
    await rm(stage, recursiveCleanup).catch(() => undefined);
  }
}

async function pruneReleases(directory: string, keep: Set<string | undefined>): Promise<void> {
  const cutoff = Date.now() - releaseGracePeriod;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name) || keep.has(entry.name)) continue;
    const path = resolve(directory, entry.name);
    if (dirname(path) !== resolve(directory) || path === sourceRoot) continue;
    const info = await lstat(path).catch(() => undefined);
    if (info?.isDirectory() && info.mtimeMs < cutoff) await rm(path, recursiveCleanup).catch(() => undefined);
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

export async function syncInstalledRuntime(home = agentDeckHome()): Promise<RuntimeInstallation | null> {
  await maintainCodexLoginProfiles(home);
  const active = await installedRuntime(home).catch(missingOnCorruption);
  // Older editor windows can still activate after another window installed a newer release.
  if (active && compareVersions(await runtimeVersion(), active.version) < 0) return active;
  const node = active && !(await isMissing(active.node)) ? active.node : await findStandaloneNode(home);
  return node ? installRuntime(node, home, true) : null;
}

async function findStandaloneNode(home: string): Promise<string | undefined> {
  const names = process.platform === 'win32' ? ['node.exe'] : ['node', 'nodejs'];
  const folders = pathDirectories();
  const candidates = new Set(folders.flatMap(folder => names.map(name => join(folder, name))));
  if (standaloneNodeName.test(basename(process.execPath))) candidates.add(process.execPath);
  const probe = 'process.release.name === "node" && !process.versions.electron && Number(process.versions.node.split(".")[0]) >= 20';
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      const { stdout } = await promisify(execFile)(candidate, ['-p', probe],
        { timeout: 2000, windowsHide: true, env: runtimeChildEnv(home) });
      if (stdout.trim() === 'true') return candidate;
    } catch {
      // Try the next candidate if this executable is unavailable or cannot run.
    }
  }
  return undefined;
}

export async function runtimeVersion(): Promise<string> {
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
