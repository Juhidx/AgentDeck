import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, lstat, mkdir, realpath, rm, unlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { eventIdentifier, isProvider, relayJobIdentifier } from '../../shared/events';
import type { Provider } from '../../shared/providers';
import { isRelayProvider, maxRelayPromptBytes, routeForProvider, type RelayModelOverrides, type RelayProvider,
  type RelayTerminalStatus } from '../../shared/relay';
import { queueDesktopAlert } from '../alerts/desktop';
import { routeRelayJob } from '../alerts/router';
import { recursiveCleanup } from '../artifact-cleanup';
import { relayLaunchTokenEnv, runtimeChildEnv } from '../child-environment';
import { errorCode, hash, json, object, readBoundedFile, RuntimeError, writeAtomically } from '../files';
import { installedRuntime, launcherPath } from '../install';
import { LockBusyError, withFileLock } from '../locks';
import { agentDeckHome, fleetDir } from '../paths';
import { redactCredentials } from '../private-text';
import { windowsProcessStartedAt } from '../processes';
import { readRelayOverrides, relayJobOwner, relayRunParts } from '../relay-metadata';
import { WindowsJobSupervisor } from './windows-supervisor';
import { WindowsWorkerSupervisor } from './windows-worker';
import { PosixWorkerSupervisor } from './posix-worker';
import type { ProcessSupervisor, WorkerActivity, WorkerExitProof, WorkerResult } from './process-supervisor';
import { relayAdapters, type RelayProviderAdapter } from './provider-adapters';
import { launchSpecConsumed, readOwnedRun, recordedRunnerExited } from './run-record';
import { normalizeStageScope, StagedRelayWorkspaces } from './staged-workspaces';
import { absoluteLocalPath, canonicalDirectory, jobDirectory } from './workspace-paths';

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

export interface SubmitJob extends Omit<WorkerCommand, 'timeoutSeconds'>, JobLineage {
  provider: RelayProvider;
  workspace: string;
  input?: string;
  timeoutSeconds?: number;
  idempotencyKey?: string;
  stageId?: string;
  requestedOverrides?: RelayModelOverrides;
}

interface PreparedJob {
  id: string;
  directory: string;
  workspace: string;
  provider: RelayProvider;
  command: WorkerCommand;
  input: string;
  lineage: JobLineage;
  requestHash?: string;
  stageId: string | undefined;
  requestedOverrides: RelayModelOverrides | undefined;
}

type JobStatus = 'queued' | 'running' | WorkerResult['status'];

type RecoveryResult = { job_id: string } & (
  { outcome: 'unchanged' } |
  { outcome: 'blocked'; reason: 'runner_exit_unverified' | 'worker_exit_unverified' | 'runner_lock_held' } |
  { outcome: 'recovered'; scope: WorkerExitProof['scope'] | 'not_launched' }
);

const maxLaunchBytes = 64 * 1024;
const maxProviderEnvelopeBytes = 2 * 1024 * 1024;
const tokenFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ansiControlSequence = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'g');
export const maxRelayTimeoutSeconds = 2_147_483;
export const relayIdempotencyKeyPattern = /^[\w.-]{1,128}$/;

/** Publishes a Fleet pointer and hands a prepared worker to a detached runtime. */
export class DurableRelayJobs {
  private readonly supervisor: ProcessSupervisor;

  constructor(
    private readonly home = agentDeckHome(),
    private readonly fleet = fleetDir(),
    private readonly env = process.env,
    supervisor?: ProcessSupervisor,
    private readonly stages = new StagedRelayWorkspaces(),
  ) {
    this.supervisor = supervisor ?? (process.platform === 'win32' ?
      new WindowsWorkerSupervisor(new WindowsJobSupervisor(home)) : new PosixWorkerSupervisor());
  }

  async submit(job: SubmitJob): Promise<string> {
    return (await this.submitJob(job)).jobId;
  }

  async submitWrite(job: Omit<SubmitJob, 'stageId'>, allowedFiles: readonly string[]) {
    if (process.platform !== 'win32') throw new RuntimeError('Relay write starts require Windows stage verification.');
    const result = await this.submitJob(job, normalizeStageScope(allowedFiles));
    if (!result.stageId) throw new RuntimeError('The Relay job has no staged workspace.');
    return { jobId: result.jobId, stageId: result.stageId };
  }

  private async submitJob(job: SubmitJob, allowedFiles?: string[]): Promise<{ jobId: string; stageId?: string | undefined }> {
    requireSupportedPlatform();
    const command = parseCommand({ ...job, timeoutSeconds: job.timeoutSeconds ?? 0 });
    if (!command || !isRelayProvider(job.provider)) throw new RuntimeError('Invalid Relay worker command.');
    const stageId = relayJobIdentifier(job.stageId);
    if (job.stageId !== undefined && (!stageId || allowedFiles)) throw new RuntimeError('Invalid Relay stage ID.');
    const input = job.input ?? '';
    if (Buffer.byteLength(input) > maxRelayPromptBytes) throw new RuntimeError('Relay worker input exceeds the supported size.');
    const workspace = await canonicalDirectory(job.workspace);
    const runs = await jobDirectory(workspace, relayRunParts, true);
    const lineage = jobLineage(job);
    const requestedOverrides = readRelayOverrides(job.requestedOverrides);
    const common = { workspace, provider: job.provider, command, input, lineage, stageId, requestedOverrides };
    if (job.idempotencyKey === undefined) {
      const id = randomBytes(8).toString('hex');
      return this.startSubmission({ ...common, id, directory: join(runs, id) }, allowedFiles);
    }

    if (!relayIdempotencyKeyPattern.test(job.idempotencyKey)) throw new RuntimeError('Invalid Relay idempotency key.');
    const workspaceKey = process.platform === 'win32' ? workspace.toLowerCase() : workspace;
    const id = hash(json([workspaceKey, job.provider, job.idempotencyKey])).slice(0, 16);
    const directory = join(runs, id);
    const request = [command, input, lineage];
    const requestHash = hash(json(allowedFiles ? [...request, allowedFiles] : stageId ? [...request, stageId] : request));
    return withFileLock(join(runs, `${id}.submit.lock`), async () => {
      const existing = await lstat(directory).catch(error => {
        if (errorCode(error) !== 'ENOENT') throw error;
      });
      if (!existing) return this.startSubmission({ ...common, id, directory, requestHash }, allowedFiles);
      if (!existing.isDirectory() || relative(directory, await realpath(directory)) !== '') {
        throw new RuntimeError('The Relay idempotency key conflicts with an existing run.');
      }
      const saved = await readOwnedRun(directory, id, job.provider);
      if (saved.request_hash !== requestHash) throw new RuntimeError('The Relay idempotency key was already used for a different request.');
      return { jobId: id, stageId: relayJobIdentifier(saved.stage_id) };
    }, { waitMs: 2000, verifyOwnerIdentity: true }).catch(error => {
      if (error instanceof LockBusyError) throw new RuntimeError('A submission with this Relay idempotency key is still in progress.');
      throw error;
    });
  }

  private async startSubmission(job: PreparedJob, allowedFiles?: string[]) {
    if (!allowedFiles) return { jobId: await this.startPrepared(job), stageId: job.stageId };
    const { stage_id: stageId } = await this.stages.prepare(job.workspace, allowedFiles);
    try {
      return { jobId: await this.startPrepared({ ...job, stageId }), stageId };
    } catch (error) {
      const cleanup = await this.stages.abandon(job.workspace, stageId).catch(() => undefined);
      if (cleanup?.status !== 'abandoned') {
        throw new RuntimeError(`Relay could not start the worker. Inspect retained stage ${stageId}.`);
      }
      throw error;
    }
  }

  async readOutput(workspacePath: string, jobId: string, provider: RelayProvider) {
    const directory = await existingJobDirectory(workspacePath, jobId);
    const job = await readOwnedRun(directory, jobId, provider);
    if (job.status !== 'completed') return;
    if (relayAdapters.get(provider)?.completedAnswer) {
      const { bytes } = await readBoundedFile(join(directory, 'result.json'), { maxBytes: 128 * 1024, whole: true, stable: true });
      const result = object(JSON.parse(bytes.toString('utf8')));
      if (typeof result?.output !== 'string' || typeof result.output_truncated !== 'boolean') {
        throw new RuntimeError('The completed Relay answer could not be read.');
      }
      const answer = formatWorkerOutput(result.output);
      return { ...answer, output_truncated: answer.output_truncated || result.output_truncated };
    }
    const { bytes, info } = await readBoundedFile(join(directory, 'stdout.log'), { maxBytes: 64 * 1024, stable: true });
    const clipped = info.size > bytes.length;
    const text = clipped ? new StringDecoder('utf8').write(bytes) : bytes.toString('utf8');
    const answer = formatWorkerOutput(text);
    return { ...answer, output_truncated: answer.output_truncated || clipped };
  }

  async requestCancellation(workspacePath: string, jobId: string, provider: RelayProvider) {
    const directory = await existingJobDirectory(workspacePath, jobId);
    const job = await readOwnedRun(directory, jobId, provider);
    if (job.status !== 'queued' && job.status !== 'running') return { jobId, cancellationRequested: false };
    const stop = join(directory, 'stop');
    await writeAtomically(stop, '', { createOnly: true }).catch(async error => {
      if (errorCode(error) !== 'EEXIST') throw error;
      if (!(await lstat(stop)).isFile()) throw new RuntimeError('The Relay cancellation marker must be a regular file.');
    });
    return { jobId, cancellationRequested: true };
  }

  async recover(workspacePath: string, jobId: string, provider: RelayProvider): Promise<RecoveryResult> {
    const directory = await existingJobDirectory(workspacePath, jobId);
    await readOwnedRun(directory, jobId, provider);
    return withFileLock<RecoveryResult>(join(directory, 'runner.lock'), async () => {
      const job = await readOwnedRun(directory, jobId, provider);
      if (job.status !== 'queued' && job.status !== 'running') return { job_id: jobId, outcome: 'unchanged' };
      let proof: WorkerExitProof | { scope: 'not_launched' };
      if (job.status === 'queued' && job.worker_launch === 'pending' && job.worker === undefined &&
          await launchSpecConsumed(directory)) {
        proof = { scope: 'not_launched' };
      } else {
        if (!await recordedRunnerExited(job.runner)) {
          return { job_id: jobId, outcome: 'blocked', reason: 'runner_exit_unverified' };
        }
        const recordedContainment = object(job.quiescence)?.containment;
        const workerExit = recordedContainment === this.supervisor.containment &&
          await this.supervisor.verifyWorkerExit({ directory, jobId, worker: object(job.worker) });
        if (!workerExit) return { job_id: jobId, outcome: 'blocked', reason: 'worker_exit_unverified' };
        proof = workerExit;
      }

      await unlink(join(directory, 'stdin')).catch(error => {
        if (errorCode(error) !== 'ENOENT') throw error;
      });
      await writeAtomically(join(directory, 'meta.json'), json({
        ...job, status: 'runner_lost', finished_at: Date.now(),
        quiescence: { state: 'verified_stopped', ...proof },
      }));
      return { job_id: jobId, outcome: 'recovered', scope: proof.scope };
    }, { verifyOwnerIdentity: true }).catch((error): RecoveryResult => {
      if (error instanceof LockBusyError) return { job_id: jobId, outcome: 'blocked', reason: 'runner_lock_held' };
      throw error;
    });
  }

  private async startPrepared(job: PreparedJob): Promise<string> {
    const { id: jobId, workspace, directory, provider, command, lineage, input, requestHash, stageId, requestedOverrides } = job;
    const token = randomUUID();
    const createdAt = Date.now();
    const launch = json({ ...command, provider, token, createdAt, requestHash, stageId, ...lineage });
    if (Buffer.byteLength(launch) > maxLaunchBytes) throw new RuntimeError('Relay worker arguments exceed the supported size.');
    const runner = await this.runnerEntryPoint();
    await mkdir(this.fleet, { recursive: true, mode: 0o700 });
    const fleetJobs = await jobDirectory(await canonicalDirectory(this.fleet), ['jobs'], true);

    await mkdir(directory, { mode: 0o700 });
    const record = {
      id: jobId, agent: provider, owner: relayJobOwner, status: 'queued', created_at: createdAt,
      timeout_seconds: command.timeoutSeconds, request_hash: requestHash, stage_id: stageId, requested_overrides: requestedOverrides,
      worker_launch: 'pending',
    };
    const meta = join(directory, 'meta.json');
    const pointer = join(fleetJobs, `${jobId}.json`);
    let pointerPublished = false;
    try {
      await writeAtomically(join(directory, 'stdin'), input, { createOnly: true });
      await writeAtomically(join(directory, 'launch.json'), launch, { createOnly: true });
      await writeAtomically(meta, json(record), { createOnly: true });
      await writeAtomically(pointer,
        json({ jobId, workdir: workspace, durableRunDir: directory, ...lineage }), { createOnly: true });
      pointerPublished = true;
      // The stage must own the job before the detached runner can consume the launch spec.
      if (stageId) await this.stages.attach(workspace, stageId, jobId);
    } catch (error) {
      if (pointerPublished) await unlink(pointer).catch(() => undefined);
      await rm(directory, recursiveCleanup).catch(() => undefined);
      throw error;
    }

    try {
      const child = spawn(runner.node, [runner.script, 'relay-run', workspace, jobId], {
        cwd: workspace, env: { ...runtimeChildEnv(this.home, this.env), [relayLaunchTokenEnv]: token },
        detached: true, stdio: 'ignore', windowsHide: true,
      });
      await once(child, 'spawn');
      child.unref();
    } catch {
      await Promise.allSettled(['stdin', 'launch.json'].map(name => unlink(join(directory, name))));
      const finishedAt = Date.now();
      await writeAtomically(meta, json({
        ...record, status: 'failed', finished_at: finishedAt, quiescence: { state: 'verified_stopped', scope: 'not_launched' },
      }));
      await this.alertOutcome(jobId, provider, 'failed', finishedAt);
      throw new RuntimeError('Could not start the detached Relay runner.');
    }
    return jobId;
  }

  private async runnerEntryPoint(): Promise<{ node: string; script: string }> {
    const runtime = await installedRuntime(this.home);
    if (runtime) {
      const script = launcherPath(this.home);
      await access(script).catch(() => {
        throw new RuntimeError('The installed AgentDeck launcher is unavailable. Reinstall the companion runtime.');
      });
      return { node: runtime.node, script };
    }
    if (process.versions.electron) throw new RuntimeError('Install the companion runtime before starting Relay jobs from VS Code.');
    return { node: process.execPath, script: join(__dirname, '..', 'cli.js') };
  }

  async run(workspacePath: string, jobId: string, token: string): Promise<void> {
    requireSupportedPlatform();
    if (!relayJobIdentifier(jobId) || !tokenFormat.test(token)) throw new RuntimeError('Invalid Relay launch identity.');
    const workspace = await canonicalDirectory(workspacePath);
    const directory = await jobDirectory(workspace, [...relayRunParts, jobId], false);
    const outcome = await withFileLock(join(directory, 'runner.lock'), async () => {
      const specPath = join(directory, 'launch.json');
      const { bytes } = await readBoundedFile(specPath, { maxBytes: maxLaunchBytes, whole: true, stable: true });
      const spec = object(JSON.parse(bytes.toString('utf8')));
      const command = parseCommand(spec);
      const stageId = relayJobIdentifier(spec?.stageId);
      if (!spec || !command || spec.token !== token || !isRelayProvider(spec.provider) ||
          (spec.stageId !== undefined && !stageId) ||
          typeof spec.createdAt !== 'number' || !Number.isSafeInteger(spec.createdAt) || spec.createdAt <= 0) {
        throw new RuntimeError('Invalid Relay launch specification.');
      }
      const saved = await readOwnedRun(directory, jobId, spec.provider);
      if (saved.status !== 'queued' || saved.stage_id !== stageId) {
        throw new RuntimeError('The Relay launch specification does not match the queued job.');
      }
      // Consuming the one-shot private spec before spawn prevents a second runner from launching the same job.
      await unlink(specPath);
      const record = {
        id: jobId, agent: spec.provider, owner: relayJobOwner, created_at: spec.createdAt,
        timeout_seconds: command.timeoutSeconds, request_hash: spec.requestHash, stage_id: stageId,
        requested_overrides: readRelayOverrides(saved.requested_overrides),
      };
      const meta = join(directory, 'meta.json');
      const runner = { pid: process.pid, started_at: await windowsProcessStartedAt(process.pid) };
      let status: JobStatus = 'queued';
      let outputIssue: 'unusable_provider_answer' | undefined;
      let heartbeatAt = 0;
      let activity: WorkerActivity | undefined;
      let handedToSupervisor = false;
      const publish = (next: JobStatus, result?: WorkerResult, starting = handedToSupervisor) => {
        status = next;
        heartbeatAt = Date.now();
        return writeAtomically(meta, json({
          ...record, status, runner: { ...runner, heartbeat_at: heartbeatAt },
          worker: activity,
          worker_launch: starting ? 'starting' : 'pending',
          ...(!result && status === 'running' && {
            quiescence: { state: 'active', containment: this.supervisor.containment },
          }),
          ...(result && {
            finished_at: heartbeatAt, exit_code: result.exitCode, result_issue: outputIssue,
            quiescence: {
              state: result.quiescence, containment: result.containment,
              scope: result.quiescence === 'verified_stopped' ? stoppedScope(result.containment) : undefined,
              no_worker: result.noWorker,
            },
          }),
        }));
      };
      let result: WorkerResult;
      try {
        await publish('queued');
        const workingDirectory = stageId ? await this.stages.workerDirectory(workspace, stageId, jobId) : workspace;
        const env = workerEnvironment(this.home, this.env, spec, jobId, stageId ? workingDirectory : undefined);
        // Publish the handoff before any worker can launch. A crashed runner
        // can only be recovered as never launched while this marker is pending.
        await publish('queued', undefined, true);
        handedToSupervisor = true;
        result = await this.supervisor.run({ ...command, jobId, token, workspace: workingDirectory, directory, env }, async worker => {
          activity = worker ?? activity;
          const next = activity ? 'running' : status;
          if (next !== status || Date.now() - heartbeatAt >= 5000) await publish(next);
        });
      } catch {
        result = { status: 'failed', quiescence: handedToSupervisor ? 'unknown' : 'verified_stopped' };
      } finally {
        await unlink(join(directory, 'stdin')).catch(() => undefined);
      }
      const adapter = relayAdapters.get(spec.provider);
      if (result.status === 'completed' && adapter?.completedAnswer) {
        try {
          await publishProviderAnswer(directory, adapter);
        } catch {
          outputIssue = 'unusable_provider_answer';
          result = { ...result, status: 'failed' };
        }
      }
      await publish(result.status, result);
      return { provider: spec.provider, status: result.status, finishedAt: heartbeatAt };
    });
    await this.alertOutcome(jobId, outcome.provider, outcome.status, outcome.finishedAt);
  }

  private async alertOutcome(jobId: string, provider: RelayProvider, status: RelayTerminalStatus, finishedAt: number) {
    try {
      const alert = await routeRelayJob({
        kind: 'relay.job', provider, route: routeForProvider(provider), jobId, status,
        occurredAt: new Date(finishedAt).toISOString(),
      }, this.home);
      if (alert.delivery === 'queued') await queueDesktopAlert(alert.id, this.home);
    } catch {
      // Alert delivery is best-effort once the terminal result is committed.
    }
  }
}

function stoppedScope(containment: WorkerResult['containment']) {
  if (containment === 'posix_process_group') return 'process_group';
  if (containment === 'windows_job_object_no_breakaway') return 'job_object';
  return 'not_launched';
}

async function publishProviderAnswer(directory: string, adapter: RelayProviderAdapter): Promise<void> {
  const { bytes } = await readBoundedFile(join(directory, 'stdout.log'),
    { maxBytes: maxProviderEnvelopeBytes, whole: true, stable: true });
  const answer = adapter.completedAnswer?.(bytes.toString('utf8'));
  if (!answer) throw new RuntimeError('The provider did not return a usable Relay answer.');
  const result = formatWorkerOutput(answer);
  if (!result.output) throw new RuntimeError('The provider did not return a usable Relay answer.');
  await writeAtomically(join(directory, 'result.json'), json(result), { createOnly: true });
}

function formatWorkerOutput(text: string) {
  const output = redactCredentials(text.replace(ansiControlSequence, '')
    .replace(/[\p{Cc}\p{Cf}]/gu, char => /[\n\r\t]/.test(char) ? char : '')).trim();
  const characters = Array.from(output);
  const limit = 16_384;
  return { output: characters.slice(0, limit).join(''), output_truncated: characters.length > limit };
}

function jobLineage(input: JobLineage): JobLineage {
  const parentProvider = isProvider(input.parentProvider) ? input.parentProvider : undefined;
  const parentSessionId = eventIdentifier(input.parentSessionId);
  const parentJobId = relayJobIdentifier(input.parentJobId);
  return { ...(parentProvider && { parentProvider }), ...(parentSessionId && { parentSessionId }),
    ...(parentJobId && { parentJobId }) };
}

async function existingJobDirectory(workspacePath: string, jobId: string) {
  if (!relayJobIdentifier(jobId)) throw new RuntimeError('The Relay job ID must contain 16 lowercase hexadecimal characters.');
  const workspace = await canonicalDirectory(workspacePath);
  return jobDirectory(workspace, [...relayRunParts, jobId], false).catch(error => {
    if (errorCode(error) === 'ENOENT') throw new RuntimeError('No AgentDeck Relay job matches this ID and workspace.');
    throw error;
  });
}

function requireSupportedPlatform() {
  if (process.platform !== 'win32' && process.platform !== 'linux' && process.platform !== 'darwin') {
    throw new RuntimeError('The durable Relay runner requires Windows, Linux, or macOS.');
  }
}

function parseCommand(value: unknown): WorkerCommand | undefined {
  const record = object(value);
  if (!record) return;
  const { executable, args, timeoutSeconds } = record;
  if (typeof executable !== 'string' || !absoluteLocalPath(executable) ||
      (process.platform === 'win32' && !/\.exe$/i.test(executable)) ||
      !Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string' && !arg.includes('\0')) ||
      typeof timeoutSeconds !== 'number' || !Number.isSafeInteger(timeoutSeconds) ||
      timeoutSeconds < 0 || timeoutSeconds > maxRelayTimeoutSeconds) return;
  return { executable, args, timeoutSeconds };
}

function workerEnvironment(home: string, parent: NodeJS.ProcessEnv, spec: Record<string, unknown>, jobId: string, staged?: string) {
  const env = Object.fromEntries(Object.entries(runtimeChildEnv(home, parent)).filter(([name]) =>
    !/^AGENTDECK_(?:RELAY_JOB_ID|PARENT_(?:PROVIDER|SESSION_ID|JOB_ID))$/i.test(name) &&
    (!staged || !/^(?:GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|CEILING_DIRECTORIES)|PWD|OLDPWD|INIT_CWD)$/i.test(name))));
  if (isProvider(spec.parentProvider)) env.AGENTDECK_PARENT_PROVIDER = spec.parentProvider;
  env.AGENTDECK_PARENT_SESSION_ID = eventIdentifier(spec.parentSessionId);
  env.AGENTDECK_PARENT_JOB_ID = relayJobIdentifier(spec.parentJobId);
  env.AGENTDECK_RELAY_JOB_ID = jobId;
  if (staged) {
    env.PWD = staged;
    env.GIT_CEILING_DIRECTORIES = dirname(staged);
  }
  return env;
}
