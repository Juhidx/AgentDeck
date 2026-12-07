import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { relayJobIdentifier } from '../../../shared/events';
import type { RelayProvider } from '../../../shared/relay';
import { errorCode, RuntimeError } from '../../files';
import { installedRuntime, launcherPath } from '../../install';
import { relayRunParts } from '../../relay-metadata';
import { readOwnedRun } from '../run-record';
import { StagedRelayWorkspaces } from '../staged-workspaces';
import { canonicalDirectory, jobDirectory } from '../workspace-paths';

export async function tryInstalledLauncher(): Promise<{ node: string; launcher: string } | undefined> {
  const runtime = await installedRuntime();
  if (!runtime) return;
  return { node: runtime.node, launcher: await realpath(launcherPath()) };
}

export async function requireInstalledLauncher(message: string): Promise<{ node: string; launcher: string }> {
  const installed = await tryInstalledLauncher();
  if (!installed) throw new RuntimeError(message);
  return installed;
}

export async function requireIsolatedDirectory(
  workspace: string,
  candidate: string,
  outsideWorkspaceMessage: string,
  outsideGitMessage: string,
): Promise<void> {
  const fromProject = relative(workspace, candidate);
  if (!isAbsolute(fromProject) && fromProject !== '..' && !fromProject.startsWith(`..${sep}`)) {
    throw new RuntimeError(outsideWorkspaceMessage);
  }
  for (let ancestor = candidate;; ancestor = dirname(ancestor)) {
    const marker = await lstat(join(ancestor, '.git')).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    if (marker) throw new RuntimeError(outsideGitMessage);
    if (dirname(ancestor) === ancestor) return;
  }
}

export function privateWorkerEnvironment(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const { PATH, SystemRoot, ComSpec, LANG, LC_ALL, DBUS_SESSION_BUS_ADDRESS } = process.env;
  return {
    ...extra, PATH, SystemRoot, ComSpec, LANG, LC_ALL, DBUS_SESSION_BUS_ADDRESS,
    HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'),
    XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
    XDG_CACHE_HOME: join(home, 'cache'), TMPDIR: home, TEMP: home, TMP: home,
  };
}

export async function readBoundedStdin(maxBytes: number, invalidMessage: string, limitMessage: string): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) throw new RuntimeError(invalidMessage);
    length += chunk.length;
    if (length > maxBytes) throw new RuntimeError(limitMessage);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function requireActiveOwnedRun(
  workingDirectory: string,
  jobIdValue: unknown,
  provider: RelayProvider,
  message: string,
): Promise<{ workspace: string; directory: string; jobId: string; record: Record<string, unknown> }> {
  const jobId = relayJobIdentifier(jobIdValue);
  if (!jobId) throw new RuntimeError(message);
  const workspace = await canonicalDirectory(workingDirectory);
  const directory = await jobDirectory(workspace, [...relayRunParts, jobId], false);
  const record = await readOwnedRun(directory, jobId, provider);
  if (record.worker_launch !== 'starting' || (record.status !== 'running' && record.status !== 'queued')) {
    throw new RuntimeError(message);
  }
  return { workspace, directory, jobId, record };
}

export async function requireBoundStage(
  workspace: string,
  record: Record<string, unknown>,
  jobId: string,
  missingMessage: string,
  cwdMessage: string,
): Promise<{ stageId: string; directory: string; paths: string[] }> {
  const stageId = relayJobIdentifier(record.stage_id);
  if (process.platform !== 'win32' || !stageId) throw new RuntimeError(missingMessage);
  const stage = await new StagedRelayWorkspaces().workerScope(workspace, stageId, jobId);
  if (relative(stage.directory, await canonicalDirectory(process.cwd())) !== '') {
    throw new RuntimeError(cwdMessage);
  }
  return { stageId, directory: stage.directory, paths: stage.paths };
}
