import { lstat, mkdir, mkdtemp, realpath, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { relayJobIdentifier } from '../../../shared/events';
import { maxRelayPromptBytes, relayModelPattern, type RelayModelOverrides } from '../../../shared/relay';
import { recursiveCleanup } from '../../artifact-cleanup';
import { findExecutable, pathDirectories } from '../../executables';
import { errorCode, readBoundedFile, RuntimeError, unlinkWithRetry, writeAtomically } from '../../files';
import { installedRuntime } from '../../install';
import { relayRunParts } from '../../relay-metadata';
import { sanitizeWorkerOutput } from '../job-output';
import { readOwnedRun } from '../run-record';
import { absoluteLocalPath, canonicalDirectory, jobDirectory } from '../workspace-paths';
import { KimiKap } from './kimi-kap';
import { RelayProviderAdapter } from './adapter';
import { resolveRelayBinary } from './executable';

const profile = 'agentdeck-relay-consult';
const profileText = [
  '---', `name: ${profile}`, 'description: AgentDeck read-only consultation',
  'tools: [Read, Grep, Glob]', 'subagents: []', '---',
  'Complete only the requested consultation. Read only the assigned workspace using absolute paths.',
  'Respect the caller\'s file scope. Do not write, run commands, delegate, or invoke MCP tools.',
].join('\n');
const modelVariables = [
  'KIMI_MODEL_NAME', 'KIMI_MODEL_API_KEY', 'KIMI_MODEL_PROVIDER_TYPE', 'KIMI_MODEL_BASE_URL',
  'KIMI_MODEL_MAX_CONTEXT_SIZE', 'KIMI_MODEL_CAPABILITIES', 'KIMI_MODEL_DISPLAY_NAME',
  'KIMI_MODEL_MAX_OUTPUT_SIZE', 'KIMI_MODEL_REASONING_KEY', 'KIMI_MODEL_THINKING_EFFORT', 'KIMI_MODEL_ADAPTIVE_THINKING',
] as const;
const stateName = 'kimi-private';
const scratchMarker = 'kimi-scratch';
const scratchPrefix = (jobId: string) => `AgentDeck Kimi ${jobId}-`;

export class KimiRelayAdapter extends RelayProviderAdapter {
  readonly provider = 'kimi';
  readonly reasoningEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

  override isEnabled(): boolean {
    return relayModelPattern.test(process.env.KIMI_MODEL_NAME ?? '') && !!process.env.KIMI_MODEL_API_KEY?.trim();
  }

  protected async prepareRead(overrides: RelayModelOverrides, workspace: string) {
    if (!this.isEnabled()) throw new RuntimeError('Kimi Relay requires KIMI_MODEL_NAME and KIMI_MODEL_API_KEY.');
    await requireUnmanagedKimi();
    const command = await kimiCommand();
    if (!command) throw new RuntimeError('Install Kimi Code or set KIMI_BIN to its executable or npm main.mjs.');
    const root = await canonicalDirectory(workspace);
    const runtime = await installedRuntime();
    if (!runtime && process.versions.electron) throw new RuntimeError('Install the companion runtime before starting Kimi Relay.');
    return {
      executable: runtime?.node ?? process.execPath,
      args: [__filename, command.executable, command.script ?? '', root, overrides.model ?? '', overrides.reasoningEffort ?? ''],
    };
  }

  override completedAnswer(stdout: string): string | undefined {
    return stdout.trim() || undefined;
  }

  override async cleanupRun(directory: string, jobId: string): Promise<void> {
    // The bounded result is published before cleanup. Kimi stdout only carries the answer.
    await unlinkWithRetry(join(directory, 'stdout.log')).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    await rm(join(directory, stateName), recursiveCleanup);
    const marker = join(directory, scratchMarker);
    const recorded = await readBoundedFile(marker, { maxBytes: 120, whole: true }).then(result => result.bytes.toString(), error => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    if (recorded && basename(recorded) === recorded && recorded.startsWith(scratchPrefix(jobId)) &&
        /^[A-Za-z0-9]{6}$/.test(recorded.slice(scratchPrefix(jobId).length))) {
      // The working directory should be empty. Never recursively remove an
      // external path based on a run marker.
      await rmdir(join(tmpdir(), recorded)).catch(error => {
        if (errorCode(error) !== 'ENOENT' && errorCode(error) !== 'ENOTEMPTY') throw error;
      });
    }
    if (recorded !== undefined) await unlink(marker);
  }
}

async function kimiCommand(): Promise<{ executable: string; script?: string } | undefined> {
  const override = process.env.KIMI_BIN?.trim();
  if (override && basename(override) === 'main.mjs') {
    if (!absoluteLocalPath(override) || !(await lstat(override).catch(() => undefined))?.isFile()) {
      throw new RuntimeError('KIMI_BIN must point to a local Kimi Code npm main.mjs.');
    }
    return { executable: process.execPath, script: await realpath(override) };
  }
  const executable = await resolveRelayBinary('KIMI_BIN', () => findExecutable(
    [...pathDirectories(), join(homedir(), '.local', 'bin')], [process.platform === 'win32' ? 'kimi.exe' : 'kimi']));
  if (executable) return { executable };
}

async function requireUnmanagedKimi(): Promise<void> {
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

function isolatedEnvironment(home: string, model: string, effort: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(modelVariables.map(key => [key, process.env[key]]));
  if (model) env.KIMI_MODEL_NAME = model;
  if (effort) env.KIMI_MODEL_THINKING_EFFORT = effort;
  return {
    ...env, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'),
    XDG_CONFIG_HOME: join(home, 'xdg-config'), XDG_DATA_HOME: join(home, 'xdg-data'),
    XDG_CACHE_HOME: join(home, 'xdg-cache'), TMPDIR: home, TEMP: home, TMP: home,
    KIMI_CODE_HOME: home, KIMI_DISABLE_TELEMETRY: '1',
  };
}

async function runWorker(args: string[]): Promise<void> {
  const [executable, script, workingDirectory, model = '', effort = ''] = args;
  const jobId = relayJobIdentifier(process.env.AGENTDECK_RELAY_JOB_ID);
  const adapter = new KimiRelayAdapter();
  if (!jobId || !adapter.isEnabled() || !executable || !absoluteLocalPath(executable) || !workingDirectory ||
      (script && !absoluteLocalPath(script))) throw new RuntimeError('Invalid Kimi Relay worker invocation.');
  await requireUnmanagedKimi();
  const workspace = await canonicalDirectory(workingDirectory);
  const directory = await jobDirectory(workspace, [...relayRunParts, jobId], false);
  const record = await readOwnedRun(directory, jobId, 'kimi');
  if (record.worker_launch !== 'starting' || (record.status !== 'running' && record.status !== 'queued')) {
    throw new RuntimeError('Kimi Relay requires an active owned run.');
  }
  const home = join(directory, stateName);
  const scratch = await mkdtemp(join(tmpdir(), scratchPrefix(jobId)));
  try {
    const privateWorkspace = await realpath(scratch);
    await requireIsolatedWorkspace(workspace, privateWorkspace);
    await writeAtomically(join(directory, scratchMarker), basename(scratch), { createOnly: true });
    await mkdir(home, { mode: 0o700 });
    const agents = await jobDirectory(home, ['agents'], true);
    await writeFile(join(agents, `${profile}.md`), profileText, { flag: 'wx', mode: 0o600 });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      if (!Buffer.isBuffer(chunk)) throw new RuntimeError('Kimi Relay received invalid input.');
      size += chunk.length;
      if (size > maxRelayPromptBytes) throw new RuntimeError('Kimi Relay input exceeds the supported size.');
      chunks.push(chunk);
    }
    const input = Buffer.concat(chunks).toString('utf8');
    const framed = `Requested workspace: ${workspace}\n\n${input}`;
    if (Buffer.byteLength(framed) > maxRelayPromptBytes) throw new RuntimeError('Kimi Relay input exceeds the supported size.');
    const answer = await new KimiKap().consult(script ? process.execPath : executable, script ? [script] : [], privateWorkspace,
      isolatedEnvironment(home, model, effort), profile, framed);
    process.stdout.write(sanitizeWorkerOutput(answer));
  } finally {
    await rmdir(scratch).catch(() => undefined);
  }
}

if (require.main === module) {
  void runWorker(process.argv.slice(2)).catch(error => {
    process.stderr.write((error instanceof RuntimeError ? error.message : 'Kimi Relay could not complete the consultation.') + '\n');
    process.exitCode = 1;
  });
}
