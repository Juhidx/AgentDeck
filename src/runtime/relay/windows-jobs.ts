import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, realpath, rm, unlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { eventIdentifier, isProvider, relayJobIdentifier } from '../../shared/events';
import type { Provider } from '../../shared/providers';
import { isRelayProvider, type RelayProvider } from '../../shared/relay';
import { recursiveCleanup } from '../artifact-cleanup';
import { runtimeChildEnv } from '../child-environment';
import { errorCode, json, object, readBoundedFile, RuntimeError, writeAtomically } from '../files';
import { withFileLock } from '../locks';
import { agentDeckHome, fleetDir } from '../paths';
import { WindowsJobSupervisor } from './windows-supervisor';
import { WindowsWorkerSupervisor, type WindowsWorkerResult } from './windows-worker';

interface WorkerCommand {
  executable: string;
  args: string[];
  timeoutSeconds: number;
}

interface JobLineage {
  parentProvider?: Provider;
  parentSessionId?: string;
  parentJobId?: string;
}

interface SubmitJob extends Omit<WorkerCommand, 'timeoutSeconds'>, JobLineage {
  provider: RelayProvider;
  workspace: string;
  input?: string;
  timeoutSeconds?: number;
}

type JobStatus = 'queued' | 'running' | WindowsWorkerResult['status'];

const runParts = ['.worker-state', 'durable-jobs', 'runs'];
const maxLaunchBytes = 64 * 1024;
const tokenFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** Publishes a Fleet pointer and hands a prepared Windows worker to a detached runtime. */
export class DurableWindowsJobs {
  private readonly supervisor: Pick<WindowsWorkerSupervisor, 'run'>;

  constructor(
    private readonly home = agentDeckHome(),
    private readonly fleet = fleetDir(),
    private readonly env = process.env,
    supervisor?: Pick<WindowsWorkerSupervisor, 'run'>,
  ) {
    this.supervisor = supervisor ?? new WindowsWorkerSupervisor(new WindowsJobSupervisor(home));
  }

  async submit(job: SubmitJob): Promise<string> {
    requireWindows();
    const command = parseCommand({ ...job, timeoutSeconds: job.timeoutSeconds ?? 0 });
    if (!command || !isRelayProvider(job.provider)) throw new RuntimeError('Invalid Windows Relay worker command.');
    const input = job.input ?? '';
    if (Buffer.byteLength(input) > maxLaunchBytes) throw new RuntimeError('Relay worker input exceeds the supported size.');
    const workspace = await canonicalDirectory(job.workspace);
    const runs = await jobDirectory(workspace, runParts, true);
    const jobId = randomBytes(8).toString('hex');
    const token = randomUUID();
    const createdAt = Date.now();
    const directory = join(runs, jobId);
    const parentProvider = isProvider(job.parentProvider) ? job.parentProvider : undefined;
    const parentSessionId = eventIdentifier(job.parentSessionId);
    const parentJobId = relayJobIdentifier(job.parentJobId);
    const launch = json({ ...command, provider: job.provider, token, createdAt, parentProvider, parentSessionId, parentJobId });
    if (Buffer.byteLength(launch) > maxLaunchBytes) throw new RuntimeError('Relay worker arguments exceed the supported size.');
    await mkdir(this.fleet, { recursive: true, mode: 0o700 });
    const fleetJobs = await jobDirectory(await canonicalDirectory(this.fleet), ['jobs'], true);

    await mkdir(directory, { mode: 0o700 });
    const record = {
      id: jobId, agent: job.provider, status: 'queued', created_at: createdAt, timeout_seconds: command.timeoutSeconds,
    };
    const meta = join(directory, 'meta.json');
    try {
      await writeAtomically(join(directory, 'stdin'), input, { createOnly: true });
      await writeAtomically(join(directory, 'launch.json'), launch, { createOnly: true });
      await writeAtomically(meta, json(record), { createOnly: true });
      await writeAtomically(join(fleetJobs, `${jobId}.json`),
        json({ jobId, workdir: workspace, durableRunDir: directory, parentProvider, parentSessionId, parentJobId }), { createOnly: true });
    } catch (error) {
      await rm(directory, recursiveCleanup).catch(() => undefined);
      throw error;
    }

    const child = spawn(process.execPath, [join(__dirname, '..', 'cli.js'), 'relay-run-windows', workspace, jobId, token], {
      cwd: workspace, env: runtimeChildEnv(this.home, this.env), detached: true, stdio: 'ignore', windowsHide: true,
    });
    try {
      await once(child, 'spawn');
      child.unref();
    } catch {
      await Promise.allSettled(['stdin', 'launch.json'].map(name => unlink(join(directory, name))));
      await writeAtomically(meta, json({ ...record, status: 'failed', finished_at: Date.now(), quiescence: { state: 'unknown' } }));
      throw new RuntimeError('Could not start the detached Windows Relay runner.');
    }
    return jobId;
  }

  async run(workspacePath: string, jobId: string, token: string): Promise<void> {
    requireWindows();
    if (!relayJobIdentifier(jobId) || !tokenFormat.test(token)) throw new RuntimeError('Invalid Relay launch identity.');
    const workspace = await canonicalDirectory(workspacePath);
    const directory = await jobDirectory(workspace, [...runParts, jobId], false);
    await withFileLock(join(directory, 'runner.lock'), async () => {
      const specPath = join(directory, 'launch.json');
      const { bytes } = await readBoundedFile(specPath, { maxBytes: maxLaunchBytes, whole: true, stable: true });
      const spec = object(JSON.parse(bytes.toString('utf8')));
      const command = parseCommand(spec);
      if (!spec || !command || spec.token !== token || !isRelayProvider(spec.provider) ||
          typeof spec.createdAt !== 'number' || !Number.isSafeInteger(spec.createdAt) || spec.createdAt <= 0) {
        throw new RuntimeError('Invalid Windows Relay launch specification.');
      }
      // Consuming the one-shot private spec before spawn prevents a second runner from launching the same job.
      await unlink(specPath);
      const record = {
        id: jobId, agent: spec.provider, created_at: spec.createdAt, timeout_seconds: command.timeoutSeconds,
      };
      const meta = join(directory, 'meta.json');
      let status: JobStatus = 'queued';
      let heartbeatAt = 0;
      const publish = (next: JobStatus, result?: WindowsWorkerResult) => {
        status = next;
        heartbeatAt = Date.now();
        return writeAtomically(meta, json({
          ...record, status, runner: { pid: process.pid, heartbeat_at: heartbeatAt },
          ...(!result && status === 'running' && {
            quiescence: { state: 'active', containment: 'windows_job_object_no_breakaway' },
          }),
          ...(result && { finished_at: heartbeatAt, exit_code: result.exitCode,
            quiescence: { state: result.quiescence, containment: result.quiescence === 'verified_stopped' &&
              result.contained ? 'windows_job_object_no_breakaway' : undefined } }),
        }));
      };
      const env = workerEnvironment(this.home, this.env, spec, jobId);
      let result: WindowsWorkerResult;
      try {
        await publish('queued');
        result = await this.supervisor.run({ ...command, jobId, token, workspace, directory, env }, async started => {
          const next = started ? 'running' : status;
          if (next !== status || Date.now() - heartbeatAt >= 5000) await publish(next);
        });
      } catch {
        result = { status: 'failed', quiescence: 'unknown' };
      } finally {
        await unlink(join(directory, 'stdin')).catch(() => undefined);
      }
      await publish(result.status, result);
    });
  }
}

function requireWindows() {
  if (process.platform !== 'win32') throw new RuntimeError('This durable Relay runner requires Windows.');
}

function parseCommand(value: unknown): WorkerCommand | undefined {
  const record = object(value);
  if (!record) return;
  const { executable, args, timeoutSeconds } = record;
  if (typeof executable !== 'string' || !/^[a-z]:[\\/][^:\0\r\n]*\.exe$/i.test(executable) ||
      !Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string' && !arg.includes('\0')) ||
      typeof timeoutSeconds !== 'number' || !Number.isSafeInteger(timeoutSeconds) ||
      timeoutSeconds < 0 || timeoutSeconds > 2_147_483) return;
  return { executable, args, timeoutSeconds };
}

async function canonicalDirectory(path: string): Promise<string> {
  if (!/^[a-z]:[\\/][^:\0\r\n]*$/i.test(path)) throw new RuntimeError('Relay requires an absolute local directory.');
  const canonical = await realpath(path);
  if (!/^[a-z]:[\\/][^:\0\r\n]*$/i.test(canonical) || !(await lstat(canonical)).isDirectory()) {
    throw new RuntimeError('Relay requires an absolute local directory.');
  }
  return canonical;
}

async function jobDirectory(root: string, parts: readonly string[], create: boolean) {
  let directory = root;
  for (const part of parts) {
    directory = join(directory, part);
    if (create) await mkdir(directory, { mode: 0o700 }).catch(error => {
      if (errorCode(error) !== 'EEXIST') throw error;
    });
    if (!(await lstat(directory)).isDirectory() || relative(directory, await realpath(directory)) !== '') {
      throw new RuntimeError('Relay job directories must remain inside their workspace.');
    }
  }
  return directory;
}

function workerEnvironment(home: string, parent: NodeJS.ProcessEnv, spec: Record<string, unknown>, jobId: string) {
  const env = Object.fromEntries(Object.entries(runtimeChildEnv(home, parent)).filter(([name]) =>
    !/^AGENTDECK_(?:RELAY_JOB_ID|PARENT_(?:PROVIDER|SESSION_ID|JOB_ID))$/i.test(name)));
  if (isProvider(spec.parentProvider)) env.AGENTDECK_PARENT_PROVIDER = spec.parentProvider;
  env.AGENTDECK_PARENT_SESSION_ID = eventIdentifier(spec.parentSessionId);
  env.AGENTDECK_PARENT_JOB_ID = relayJobIdentifier(spec.parentJobId);
  env.AGENTDECK_RELAY_JOB_ID = jobId;
  return env;
}
