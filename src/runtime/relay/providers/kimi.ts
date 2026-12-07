import { access, lstat, mkdir, mkdtemp, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { relayJobIdentifier } from '../../../shared/events';
import { maxRelayPromptBytes, relayModelPattern, type RelayModelOverrides } from '../../../shared/relay';
import { recursiveCleanup } from '../../artifact-cleanup';
import { findExecutable, pathDirectories } from '../../executables';
import { errorCode, readBoundedFile, removeEmptyDirectoryWithRetry, RuntimeError, unlinkWithRetry, writeAtomically } from '../../files';
import { installedRuntime, launcherPath } from '../../install';
import { relayRunParts } from '../../relay-metadata';
import { sanitizeWorkerOutput } from '../job-output';
import { readOwnedRun } from '../run-record';
import { readScopedFile, scopedTarget } from '../stage-files';
import { StagedRelayWorkspaces } from '../staged-workspaces';
import { absoluteLocalPath, canonicalDirectory, jobDirectory } from '../workspace-paths';
import { KimiAccountCredentials } from './kimi-account';
import { KimiKap, type KimiFileTool } from './kimi-kap';
import { RelayProviderAdapter } from './adapter';
import { resolveRelayBinary } from './executable';

const profile = 'agentdeck-relay-consult';
const consultTools = ['Read', 'Grep', 'Glob'] as const;
const stageTools = ['Read', 'Edit', 'Write'] as const;
const profileText = [
  '---', `name: ${profile}`, 'description: AgentDeck read-only consultation',
  `tools: [${consultTools.join(', ')}]`, 'subagents: []', '---',
  'Complete only the requested consultation. Read only the assigned workspace using absolute paths.',
  'Respect the caller\'s file scope. Do not write, run commands, delegate, or invoke MCP tools.',
].join('\n');
const writeProfileText = [
  '---', `name: ${profile}`, 'description: AgentDeck staged edit',
  `tools: [${stageTools.join(', ')}]`, 'subagents: []', '---',
  'Work only on the assigned staged files using absolute paths. Respect the caller\'s file scope.',
  'Do not run commands, delegate, invoke MCP tools, or apply the stage.',
].join('\n');
const modelVariables = [
  'KIMI_MODEL_NAME', 'KIMI_MODEL_API_KEY', 'KIMI_MODEL_PROVIDER_TYPE', 'KIMI_MODEL_BASE_URL',
  'KIMI_MODEL_MAX_CONTEXT_SIZE', 'KIMI_MODEL_CAPABILITIES', 'KIMI_MODEL_DISPLAY_NAME',
  'KIMI_MODEL_MAX_OUTPUT_SIZE', 'KIMI_MODEL_REASONING_KEY', 'KIMI_MODEL_THINKING_EFFORT', 'KIMI_MODEL_ADAPTIVE_THINKING',
] as const;
const stateName = 'kimi-private';
const scratchMarker = 'kimi-scratch';
const scratchPrefix = (jobId: string) => `AgentDeck Kimi ${jobId}-`;
export const kimiWorkerCommand = 'relay-kimi-worker';

export class KimiRelayAdapter extends RelayProviderAdapter {
  readonly provider = 'kimi';
  readonly reasoningEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

  constructor(
    private readonly resolveCommand = kimiCommand,
    private readonly account = new KimiAccountCredentials(),
  ) { super(); }

  override async isEnabled(): Promise<boolean> {
    return !!await kimiModelEnvironment(this.account);
  }

  protected async prepareRead(overrides: RelayModelOverrides, workspace: string) {
    return this.prepareCommand(overrides, await canonicalDirectory(workspace), false);
  }

  override async prepareWrite(overrides: RelayModelOverrides, workspace: string) {
    if (process.platform !== 'win32') throw new RuntimeError('Kimi Relay writes require Windows stage verification.');
    const root = await canonicalDirectory(workspace);
    return this.prepareCommand(this.validateOverrides(overrides), root, true);
  }

  private async prepareCommand(overrides: RelayModelOverrides, root: string, staged: boolean) {
    await requireKimiModelEnvironment(this.account, overrides.model, overrides.reasoningEffort);
    await requireUnmanagedKimi();
    const command = await this.resolveCommand();
    if (!command) throw new RuntimeError('Install Kimi Code or set KIMI_BIN to its executable or npm main.mjs.');
    const runtime = await installedRuntime();
    if (!runtime && process.versions.electron) throw new RuntimeError('Install the companion runtime before starting Kimi Relay.');
    const launcher = runtime ? launcherPath() : undefined;
    if (launcher) await access(launcher);
    return {
      executable: runtime?.node ?? process.execPath,
      args: [...(launcher ? [launcher, kimiWorkerCommand] : [__filename]),
        command.executable ?? '', command.script ?? '', root, overrides.model ?? '', overrides.reasoningEffort ?? '',
        ...(staged ? ['stage'] : [])],
    };
  }

  override completedAnswer(stdout: string): string | undefined {
    return stdout.trim() || undefined;
  }

  override async cleanupRun(directory: string, jobId: string): Promise<void> {
    // The bounded result is published before cleanup. Kimi stdout only carries the answer.
    const results = await Promise.allSettled([
      removeIfPresent(join(directory, 'stdout.log')),
      rm(join(directory, stateName), recursiveCleanup),
      this.cleanupScratch(directory, jobId),
    ]);
    if (results.some(result => result.status === 'rejected')) throw new RuntimeError('Kimi Relay run cleanup failed.');
  }

  private async cleanupScratch(directory: string, jobId: string): Promise<void> {
    const marker = join(directory, scratchMarker);
    const recorded = await readBoundedFile(marker, { maxBytes: 120, whole: true }).then(result => result.bytes.toString(), error => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    if (recorded && basename(recorded) === recorded && recorded.startsWith(scratchPrefix(jobId)) &&
        /^[A-Za-z0-9]{6}$/.test(recorded.slice(scratchPrefix(jobId).length))) {
      // The working directory should be empty. Never recursively remove an
      // external path based on a run marker.
      await removeEmptyDirectoryWithRetry(join(tmpdir(), recorded)).catch(error => {
        if (errorCode(error) !== 'ENOENT') throw error;
      });
    }
    if (recorded !== undefined) await removeIfPresent(marker);
  }
}

async function removeIfPresent(path: string): Promise<void> {
  await unlinkWithRetry(path).catch(error => {
    if (errorCode(error) !== 'ENOENT') throw error;
  });
}

async function kimiCommand(): Promise<{ executable?: string; script?: string } | undefined> {
  const override = process.env.KIMI_BIN?.trim();
  if (override && basename(override) === 'main.mjs') {
    if (!absoluteLocalPath(override) || !(await lstat(override).catch(() => undefined))?.isFile()) {
      throw new RuntimeError('KIMI_BIN must point to a local Kimi Code npm main.mjs.');
    }
    return { script: await realpath(override) };
  }
  const directories = [...pathDirectories(), join(homedir(), '.local', 'bin')];
  const executable = await resolveRelayBinary('KIMI_BIN', () => findExecutable(
    directories, [process.platform === 'win32' ? 'kimi.exe' : 'kimi']));
  if (executable) return { executable };
  // npm installs Windows shims directly in the prefix and POSIX shims in bin/.
  for (const directory of new Set(directories)) {
    const packages = process.platform === 'win32' ? join(directory, 'node_modules') :
      join(dirname(directory), 'lib', 'node_modules');
    const entry = join(packages, '@moonshot-ai', 'kimi-code', 'dist', 'main.mjs');
    const script = await realpath(entry).catch(() => undefined);
    if (script && absoluteLocalPath(script) && (await lstat(script).catch(() => undefined))?.isFile()) return { script };
  }
}

async function requireUnmanagedKimi(): Promise<void> {
  // Kimi Code 2.9.0 hardcodes this Windows root and watches it for policy changes.
  const managedRoot = process.platform === 'win32' ? 'C:\\Program Files\\Kimi\\Code' :
    process.platform === 'darwin' ? '/Library/Application Support/Kimi/Code' : '/etc/kimi/code';
  try {
    await lstat(managedRoot);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw new RuntimeError('Could not verify the Kimi managed-policy location.');
  }
  throw new RuntimeError('Kimi Relay is unavailable with organization-managed Kimi configuration.');
}

async function requireIsolatedWorkspace(workspace: string, scratch: string): Promise<void> {
  const fromProject = relative(workspace, scratch);
  if (!isAbsolute(fromProject) && fromProject !== '..' && !fromProject.startsWith(`..${sep}`)) {
    throw new RuntimeError('Kimi Relay needs a temporary working directory outside the requested workspace.');
  }
  // Kimi discovers profiles from the nearest Git root even when the API
  // workspace root is explicit.
  for (let parent = scratch;; parent = dirname(parent)) {
    const marker = await lstat(join(parent, '.git')).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    if (marker) throw new RuntimeError('Kimi Relay needs a temporary working directory outside Git worktrees.');
    if (dirname(parent) === parent) return;
  }
}

async function kimiModelEnvironment(account: KimiAccountCredentials, model?: string, effort?: string) {
  const { KIMI_MODEL_NAME: name, KIMI_MODEL_API_KEY: key } = process.env;
  if (name?.trim() || key?.trim()) {
    if (!relayModelPattern.test(name ?? '') || !key?.trim()) return;
    const env = Object.fromEntries(modelVariables.map(variable => [variable, process.env[variable]]));
    if (model) env.KIMI_MODEL_NAME = model;
    if (effort) env.KIMI_MODEL_THINKING_EFFORT = effort;
    return { env };
  }
  const env = await account.modelEnvironment(model);
  if (!env) return;
  if (effort) env.KIMI_MODEL_THINKING_EFFORT = effort;
  return { env, accessToken: env.KIMI_MODEL_API_KEY };
}

async function requireKimiModelEnvironment(account: KimiAccountCredentials, model?: string, effort?: string) {
  const env = await kimiModelEnvironment(account, model, effort);
  if (env) return env;
  throw new RuntimeError('Set KIMI_MODEL_NAME and KIMI_MODEL_API_KEY, or refresh a supported Kimi Code sign-in and select a managed model.');
}

function isolatedEnvironment(home: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'),
    XDG_CONFIG_HOME: join(home, 'xdg-config'), XDG_DATA_HOME: join(home, 'xdg-data'),
    XDG_CACHE_HOME: join(home, 'xdg-cache'), TMPDIR: home, TEMP: home, TMP: home,
    KIMI_CODE_HOME: home, KIMI_DISABLE_TELEMETRY: '1',
  };
}

async function boundStage(workspace: string, record: Record<string, unknown>, jobId: string) {
  const stageId = relayJobIdentifier(record.stage_id);
  if (process.platform !== 'win32' || !stageId) throw new RuntimeError('Kimi Relay requires an owned Windows stage.');
  const stage = await new StagedRelayWorkspaces().workerScope(workspace, stageId, jobId);
  if (relative(stage.directory, await canonicalDirectory(process.cwd())) !== '') {
    throw new RuntimeError('Kimi Relay did not start in the linked stage.');
  }
  return stage;
}

async function approveStageFile(stage: { directory: string; paths: string[] }, candidate: string): Promise<boolean> {
  if (!isDirectLocalPath(candidate)) return false;
  const path = relative(stage.directory, candidate).split(sep).join('/');
  if (!stage.paths.includes(path)) return false;
  if (relative(stage.directory, await canonicalDirectory(stage.directory)) !== '') return false;
  // Validate the parent even for an allowed file that has not been created yet.
  await scopedTarget(stage.directory, path);
  await readScopedFile(stage.directory, path, { requireSingleLink: true });
  return true;
}

function isDirectLocalPath(candidate: string): boolean {
  return absoluteLocalPath(candidate) && !candidate.split(process.platform === 'win32' ? /[\\/]/ : '/')
    .some(segment => segment === '.' || segment === '..');
}

async function approveWorkspaceRead(workspace: string, tool: KimiFileTool, candidate: string): Promise<boolean> {
  if (!isDirectLocalPath(candidate)) return false;
  const relativePath = relative(workspace, candidate);
  if (isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith(`..${sep}`)) return false;
  try {
    if (relative(candidate, await realpath(candidate)) !== '') return false;
    const info = await lstat(candidate);
    // Grep accepts a file or a directory. Glob only searches a directory.
    return (tool !== 'Read' && info.isDirectory()) || (tool !== 'Glob' && info.isFile());
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

export async function runKimiWorker(args: string[]): Promise<void> {
  const [executable = '', script = '', workingDirectory, model = '', effort = '', mode] = args;
  const jobId = relayJobIdentifier(process.env.AGENTDECK_RELAY_JOB_ID);
  if (!jobId || !absoluteLocalPath(script || executable) || !workingDirectory ||
      args.length > 6 || (mode !== undefined && mode !== 'stage')) {
    throw new RuntimeError('Invalid Kimi Relay worker invocation.');
  }
  await requireUnmanagedKimi();
  const workspace = await canonicalDirectory(workingDirectory);
  const directory = await jobDirectory(workspace, [...relayRunParts, jobId], false);
  const record = await readOwnedRun(directory, jobId, 'kimi');
  if (record.worker_launch !== 'starting' || (record.status !== 'running' && record.status !== 'queued')) {
    throw new RuntimeError('Kimi Relay requires an active owned run.');
  }
  const { env: modelEnv, accessToken } =
    await requireKimiModelEnvironment(new KimiAccountCredentials(), model || undefined, effort || undefined);
  const home = join(directory, stateName);
  const scratch = await mkdtemp(join(tmpdir(), scratchPrefix(jobId)));
  try {
    const privateWorkspace = await realpath(scratch);
    await requireIsolatedWorkspace(workspace, privateWorkspace);
    await writeAtomically(join(directory, scratchMarker), basename(scratch), { createOnly: true });
    await mkdir(home, { mode: 0o700 });
    const stage = mode === 'stage' ? await boundStage(workspace, record, jobId) : undefined;
    const tools = stage ? stageTools : consultTools;
    const permissions = tools.map(tool => `[[permission.rules]]\ndecision = "ask"\npattern = "${tool}"\n`).join('\n');
    await writeFile(join(home, 'config.toml'), permissions, { flag: 'wx', mode: 0o600 });
    const requestedWorkspace = stage?.directory ?? workspace;
    const agents = await jobDirectory(home, ['agents'], true);
    await writeFile(join(agents, `${profile}.md`), stage ? writeProfileText : profileText, { flag: 'wx', mode: 0o600 });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      if (!Buffer.isBuffer(chunk)) throw new RuntimeError('Kimi Relay received invalid input.');
      size += chunk.length;
      if (size > maxRelayPromptBytes) throw new RuntimeError('Kimi Relay input exceeds the supported size.');
      chunks.push(chunk);
    }
    const input = Buffer.concat(chunks).toString('utf8');
    const framed = `Requested workspace: ${requestedWorkspace}\n\n${input}`;
    const answer = await new KimiKap().consult(script ? process.execPath : executable, script ? [script] : [], privateWorkspace,
      isolatedEnvironment(home, modelEnv), profile, framed, {
        tools,
        approve: (tool, path) => stage ? approveStageFile(stage, path) : approveWorkspaceRead(workspace, tool, path),
      });
    process.stdout.write(sanitizeWorkerOutput(accessToken ? answer.replaceAll(accessToken, '[redacted]') : answer));
  } finally {
    await rmdir(scratch).catch(() => undefined);
  }
}

if (require.main === module) {
  void runKimiWorker(process.argv.slice(2)).catch(error => {
    process.stderr.write((error instanceof RuntimeError ? error.message : 'Kimi Relay could not complete the consultation.') + '\n');
    process.exitCode = 1;
  });
}
