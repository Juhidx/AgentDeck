import { lstat, mkdir, mkdtemp, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { relayJobIdentifier } from '../../../shared/events';
import { maxRelayPromptBytes, relayModelPattern, type RelayModelOverrides } from '../../../shared/relay';
import { recursiveCleanup } from '../../artifact-cleanup';
import { findExecutable, pathDirectories } from '../../executables';
import { errorCode, readBoundedFile, removeEmptyDirectoryWithRetry, RuntimeError, unlinkWithRetry, writeAtomically } from '../../files';
import { sanitizeWorkerOutput } from '../job-output';
import { readScopedFile, scopedTarget } from '../stage-files';
import { absoluteLocalPath, canonicalDirectory, jobDirectory } from '../workspace-paths';
import { KimiAccountCredentials } from './kimi-account';
import { KimiKap, type KimiFileTool } from './kimi-kap';
import { RelayProviderAdapter } from './adapter';
import { resolveRelayBinary } from './executable';
import {
  privateWorkerEnvironment, readBoundedStdin, requireActiveOwnedRun, requireBoundStage,
  requireIsolatedDirectory, tryInstalledLauncher,
} from './worker-support';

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

  override async readyForRead(): Promise<boolean> {
    if (!await this.isEnabled()) return false;
    await requireUnmanagedKimi();
    return Boolean(await this.resolveCommand());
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
    const installed = await tryInstalledLauncher();
    if (!installed && process.versions.electron) throw new RuntimeError('Install the companion runtime before starting Kimi Relay.');
    return {
      executable: installed?.node ?? process.execPath,
      args: [...(installed ? [installed.launcher, kimiWorkerCommand] : [__filename]),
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
  return privateWorkerEnvironment(home, { ...env, KIMI_CODE_HOME: home, KIMI_DISABLE_TELEMETRY: '1' });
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
  const { workspace, directory, record } = await requireActiveOwnedRun(
    workingDirectory, jobId, 'kimi', 'Kimi Relay requires an active owned run.',
  );
  const { env: modelEnv, accessToken } =
    await requireKimiModelEnvironment(new KimiAccountCredentials(), model || undefined, effort || undefined);
  const home = join(directory, stateName);
  const scratch = await mkdtemp(join(tmpdir(), scratchPrefix(jobId)));
  try {
    const privateWorkspace = await realpath(scratch);
    // Kimi discovers profiles from the nearest Git root even when the API workspace root is explicit.
    await requireIsolatedDirectory(
      workspace, privateWorkspace,
      'Kimi Relay needs a temporary working directory outside the requested workspace.',
      'Kimi Relay needs a temporary working directory outside Git worktrees.',
    );
    await writeAtomically(join(directory, scratchMarker), basename(scratch), { createOnly: true });
    await mkdir(home, { mode: 0o700 });
    const stage = mode === 'stage' ? await requireBoundStage(
      workspace, record, jobId,
      'Kimi Relay requires an owned Windows stage.',
      'Kimi Relay did not start in the linked stage.',
    ) : undefined;
    const tools = stage ? stageTools : consultTools;
    const permissions = tools.map(tool => `[[permission.rules]]\ndecision = "ask"\npattern = "${tool}"\n`).join('\n');
    await writeFile(join(home, 'config.toml'), permissions, { flag: 'wx', mode: 0o600 });
    const requestedWorkspace = stage?.directory ?? workspace;
    const agents = await jobDirectory(home, ['agents'], true);
    await writeFile(join(agents, `${profile}.md`), stage ? writeProfileText : profileText, { flag: 'wx', mode: 0o600 });
    const input = await readBoundedStdin(
      maxRelayPromptBytes,
      'Kimi Relay received invalid input.',
      'Kimi Relay input exceeds the supported size.',
    );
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
