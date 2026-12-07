import { execFile } from 'node:child_process';
import { lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { relayJobIdentifier } from '../../../shared/events';
import { maxRelayPromptBytes, type RelayModelOverrides } from '../../../shared/relay';
import { recursiveCleanup } from '../../artifact-cleanup';
import { sanitizedChildEnv } from '../../child-environment';
import { executablePath, findExecutable, pathDirectories } from '../../executables';
import { errorCode, object, RuntimeError } from '../../files';
import { installedRuntime, launcherPath } from '../../install';
import { agentDeckHome } from '../../paths';
import { activeAgyWorkspace, agyReadToolName } from '../agy-read';
import { sanitizeWorkerOutput } from '../job-output';
import { absoluteLocalPath, canonicalDirectory, jobDirectory } from '../workspace-paths';
import { readRelayOverrides, RelayProviderAdapter } from './adapter';
import { resolveRelayBinary } from './executable';

const profile = 'agentdeck-consult';
const reader = 'agentdeck';
const privateRuns = 'agy-relay-runs';
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const modelEffortSuffix = /-(?:low|medium|high|xhigh|max)$/i;

export class AgyRelayAdapter extends RelayProviderAdapter {
  readonly provider = 'antigravity';
  readonly reasoningEfforts = efforts;

  constructor(private readonly resolveBinary = findAgyRelayBinary) { super(); }

  override async isEnabled(): Promise<boolean> {
    const executable = await this.resolveBinary().catch(() => undefined);
    if (!executable) return false;
    return new Promise(resolve => {
      execFile(executable, ['--version'], { env: sanitizedChildEnv(), timeout: 5000, windowsHide: true, maxBuffer: 1024 }, (error, output) => {
        const match = /^(?:agy\s+)?(\d+)\.(\d+)\.(\d+)\s*$/i.exec(output);
        if (error || !match) return resolve(false);
        const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
        resolve(major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 25))));
      });
    });
  }

  protected async prepareRead({ model, reasoningEffort }: RelayModelOverrides, workspace: string) {
    const executable = await this.resolveBinary();
    const runtime = await installedRuntime();
    if (!executable) throw new RuntimeError('Install the Antigravity CLI or set AGY_BIN to its executable.');
    if (!runtime) throw new RuntimeError('Install the companion runtime before starting Antigravity Relay.');
    const launcher = await realpath(launcherPath());
    const root = await canonicalDirectory(workspace);
    return { executable: runtime.node, args: [launcher, 'relay-agy-worker', executable, root, model ?? '', reasoningEffort ?? ''] };
  }

  override completedAnswer(stdout: string): string | undefined { return stdout.trim() || undefined; }

  override async cleanupRun(_directory: string, jobId: string): Promise<void> {
    if (!relayJobIdentifier(jobId)) throw new RuntimeError('Invalid Antigravity Relay job identifier.');
    try {
      const path = await jobDirectory(await canonicalDirectory(agentDeckHome()), [privateRuns, jobId], false);
      await rm(path, recursiveCleanup);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  }
}

async function findAgyRelayBinary(): Promise<string | undefined> {
  const windows = process.platform === 'win32';
  const directories = pathDirectories();
  if (windows && process.env.LOCALAPPDATA) {
    directories.push(join(process.env.LOCALAPPDATA, 'agy', 'bin'),
      join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity', 'bin'));
  }
  const executable = await resolveRelayBinary('AGY_BIN',
    () => findExecutable(directories, [windows ? 'agy.exe' : 'agy']));
  return executable && (!windows || executable.toLowerCase().endsWith('.exe')) ? executable : undefined;
}

export async function runAgyWorker(args: string[], consultation = new AgyCliConsultation()): Promise<void> {
  const [binary, requestedWorkspace, model, effort] = args;
  const jobId = relayJobIdentifier(process.env.AGENTDECK_RELAY_JOB_ID);
  if (args.length !== 4 || !binary || !absoluteLocalPath(binary) || !requestedWorkspace || !jobId ||
      !await executablePath(binary, false) || (process.platform === 'win32' && !binary.toLowerCase().endsWith('.exe'))) {
    throw new RuntimeError('Invalid Antigravity Relay worker invocation.');
  }
  const workspace = await activeAgyWorkspace(requestedWorkspace, jobId);
  const home = await canonicalDirectory(agentDeckHome());
  await requirePrivateWorkingDirectory(workspace, home);
  const base = await jobDirectory(home, [privateRuns], true);
  const scratch = join(base, jobId);
  await mkdir(scratch, { mode: 0o700 });
  try {
    const config = await jobDirectory(scratch, ['workspace', '.agents'], true);
    const agents = await jobDirectory(config, ['agents'], true);
    const cwd = dirname(config);
    const launcher = await realpath(launcherPath(home));
    await writeFile(join(agents, `${profile}.md`), profileText, { flag: 'wx', mode: 0o600 });
    await writeFile(join(config, 'mcp_config.json'), JSON.stringify({ mcpServers: { [reader]: {
      command: process.execPath, args: [launcher, 'relay-agy-read', workspace],
      env: { AGENTDECK_HOME: home, AGENTDECK_RELAY_JOB_ID: jobId },
      enabledTools: [agyReadToolName], tools: { [agyReadToolName]: { eager: true } },
    } } }), { flag: 'wx', mode: 0o600 });
    const overrides = readRelayOverrides(model || undefined, effort || undefined, efforts);
    const answer = await consultation.run(binary, overrides, cwd,
      privateEnvironment(scratch), await readPrompt());
    process.stdout.write(sanitizeWorkerOutput(answer));
  } finally {
    await rm(scratch, recursiveCleanup).catch(() => undefined);
  }
}

const profileText = [
  '---', `name: ${profile}`, 'description: AgentDeck workspace consultation',
  'mainAgent: true', 'subagent: false', 'commandExecutionPolicy: off', 'tools: [manage_task]', '---',
  'Complete only the assigned task. Use the AgentDeck workspace reader for exact relative file paths.',
  'Do not write files, execute commands, delegate, or use other servers.', '',
].join('\n');

export class AgyCliConsultation {
  constructor(private readonly settings: Readonly<Record<string, unknown>> = {},
    private readonly modelEnvironment: NodeJS.ProcessEnv = {}) {}

  async run(binary: string, { model, reasoningEffort }: RelayModelOverrides, cwd: string, env: NodeJS.ProcessEnv, prompt: string) {
    const settings = { ...this.settings, agentMode: '', toolPermission: 'request-review', allowNonWorkspaceAccess: false,
      disableSlashCommands: true, permissions: {
        allow: [`mcp(${reader}/${agyReadToolName})`], deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)'],
      } };
    const args = ['--settings', JSON.stringify(settings), '--agent', profile, '--input-format', 'stream-json',
      '--output-format', 'stream-json'];
    if (model) args.push('--model', model);
    if (reasoningEffort && !modelEffortSuffix.test(model ?? '')) args.push('--effort', reasoningEffort);

    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile(binary, args, { cwd, env: { ...env, ...this.modelEnvironment }, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
        (error, output) => error ? reject(new RuntimeError('Antigravity Relay could not complete its isolated session.')) : resolve(output));
      let bootstrap = '';
      child.stdin?.on('error', () => undefined);
      child.stdout?.on('data', function sendPrompt(chunk: string) {
        bootstrap += chunk;
        if (!bootstrap.includes('\n')) return;
        const lines = bootstrap.split(/\r?\n/);
        bootstrap = lines.pop() ?? '';
        if (!lines.some(line => readEvent(line)?.event === 'init')) return;
        child.stdout?.off('data', sendPrompt);
        child.stdin?.end(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`);
      });
    });
    const results = stdout.split(/\r?\n/).map(readEvent).filter(event => event?.event === 'result');
    const result = results.length === 1 ? object(results[0]?.result) : undefined;
    if (result?.status !== 'SUCCESS' || typeof result.response !== 'string' || !result.response.trim()) {
      throw new RuntimeError('Antigravity Relay did not return a usable final result.');
    }
    return result.response;
  }
}

function readEvent(line: string) {
  try { return object(JSON.parse(line)); } catch { return undefined; }
}

async function readPrompt() {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk) || (length += chunk.length) > maxRelayPromptBytes) {
      throw new RuntimeError('Antigravity Relay input exceeds the supported size.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function privateEnvironment(home: string): NodeJS.ProcessEnv {
  const { PATH, SystemRoot, ComSpec, LANG, LC_ALL, DBUS_SESSION_BUS_ADDRESS } = process.env;
  return { PATH, SystemRoot, ComSpec, LANG, LC_ALL, DBUS_SESSION_BUS_ADDRESS, HOME: home, USERPROFILE: home,
    APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'), TMPDIR: home, TEMP: home, TMP: home };
}

async function requirePrivateWorkingDirectory(workspace: string, home: string) {
  const path = relative(workspace, home);
  if (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)) {
    throw new RuntimeError('Antigravity Relay requires a runtime home outside the requested workspace.');
  }
  for (let ancestor = home;; ancestor = dirname(ancestor)) {
    const git = await lstat(join(ancestor, '.git')).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    if (git) throw new RuntimeError('Antigravity Relay requires a private runtime home outside Git worktrees.');
    if (ancestor === dirname(ancestor)) return;
  }
}
