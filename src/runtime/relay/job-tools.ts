import { eventIdentifier, isProvider, relayJobIdentifier } from '../../shared/events';
import { maxRelayPromptBytes, relayModelPattern, type RelayProvider, type RelayRoute } from '../../shared/relay';
import { object, RuntimeError } from '../files';
import { DurableRelayJobs, maxRelayTimeoutSeconds, relayIdempotencyKeyPattern } from './durable-jobs';
import type { RelayProviderAdapter } from './provider-adapters';
import { maxStageFiles, maxStagePathBytes } from './stage-files';
import { normalizeStageScope } from './staged-workspaces';

export const workspaceProperty = { type: 'string', description: 'Absolute workspace directory. Defaults to the server working directory.' };

export class RelayStartTool {
  readonly definition;
  private readonly maxPromptBytes: number;

  constructor(
    route: RelayRoute,
    private readonly adapter: RelayProviderAdapter,
    private readonly jobs: Pick<DurableRelayJobs, 'submit'>,
    private readonly currentDirectory = () => process.cwd(),
    private readonly env = process.env,
  ) {
    this.maxPromptBytes = adapter.maxPromptBytes ?? maxRelayPromptBytes;
    this.definition = {
      name: `ask_${route}_start`,
      description: 'Start a durable read-only Relay consultation. Returns the job ID for status and cancellation.',
      inputSchema: {
        type: 'object',
        properties: startProperties(adapter, this.maxPromptBytes),
        required: ['prompt'],
        additionalProperties: false,
      },
    };
  }

  async run(input: unknown) {
    const { prompt, job, overrides } = readStart(input, this.definition.inputSchema.properties, this.adapter,
      this.maxPromptBytes, this.currentDirectory, this.env);
    const command = await this.adapter.prepare(overrides, job.workspace);
    const jobId = await this.jobs.submit({ ...job, ...command, requestedOverrides: overrides,
      input: this.adapter.framePrompt?.(prompt) ?? prompt });
    return { job_id: jobId };
  }
}

export class RelayWriteStartTool {
  readonly definition;
  private readonly maxPromptBytes: number;

  constructor(
    route: RelayRoute,
    private readonly adapter: RelayProviderAdapter,
    private readonly jobs: Pick<DurableRelayJobs, 'submitWrite'>,
    private readonly env = process.env,
  ) {
    this.maxPromptBytes = Math.min(maxRelayPromptBytes, adapter.maxWritePromptBytes ?? adapter.maxPromptBytes ?? maxRelayPromptBytes);
    this.definition = {
      name: `ask_${route}_write_start`,
      description: 'Start a Windows Relay write job in an isolated stage and return its job and stage IDs. Review the stage before applying.',
      inputSchema: {
        type: 'object',
        properties: {
          ...startProperties(adapter, this.maxPromptBytes),
          prompt: { type: 'string', minLength: 1, maxLength: this.maxPromptBytes,
            description: `The prompt and allowed-file framing must fit within ${this.maxPromptBytes} UTF-8 bytes.` },
          working_directory: { type: 'string', description: 'Absolute local project directory containing the allowed files.' },
          allowed_files: { type: 'array', minItems: 1, maxItems: maxStageFiles, uniqueItems: true,
            items: { type: 'string', minLength: 1, maxLength: maxStagePathBytes } },
        },
        required: ['prompt', 'working_directory', 'allowed_files'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    };
  }

  async run(input: unknown) {
    if (relayJobIdentifier(this.env.AGENTDECK_RELAY_JOB_ID)) throw new RuntimeError('Relay workers cannot start staged write jobs.');
    if (!this.adapter.prepareWrite) throw new RuntimeError('This provider does not support Relay write starts.');
    const { prompt, job, overrides, args } = readStart(input, this.definition.inputSchema.properties, this.adapter,
      this.maxPromptBytes, () => { throw new RuntimeError('Relay writes require a working directory.'); }, this.env);
    if (!Array.isArray(args.allowed_files)) throw new RuntimeError('Relay writes require allowed file paths.');
    const files = normalizeStageScope(args.allowed_files);
    const scoped = `Edit only the listed files in this staged workspace. Do not delegate, invoke MCP tools, or apply the stage.\n` +
      `Allowed files: ${JSON.stringify(files)}\n\n${prompt}`;
    if (Buffer.byteLength(scoped) > this.maxPromptBytes) {
      throw new RuntimeError('Relay write input exceeds the byte limit after including its allowed file paths.');
    }
    const framed = this.adapter.framePrompt?.(scoped, { allowedFiles: files }) ?? scoped;
    if (Buffer.byteLength(framed) > maxRelayPromptBytes) {
      throw new RuntimeError('Relay write input exceeds the byte limit after provider framing.');
    }
    const command = await this.adapter.prepareWrite(overrides);
    const { jobId, stageId } = await this.jobs.submitWrite({ ...job, ...command, requestedOverrides: overrides, input: framed }, files);
    return { job_id: jobId, stage_id: stageId };
  }
}

function startProperties(adapter: RelayProviderAdapter, maxBytes: number) {
  return {
    prompt: { type: 'string', minLength: 1, maxLength: maxBytes, description: `A non-empty prompt of at most ${maxBytes} UTF-8 bytes.` },
    working_directory: workspaceProperty,
    model: { type: 'string', pattern: relayModelPattern.source },
    reasoning_effort: { type: 'string', enum: adapter.reasoningEfforts },
    timeout_seconds: { type: 'integer', minimum: 0, maximum: maxRelayTimeoutSeconds, default: 0 },
    idempotency_key: { type: 'string', pattern: relayIdempotencyKeyPattern.source },
  };
}

function readStart(input: unknown, properties: object, adapter: RelayProviderAdapter, maxBytes: number,
  currentDirectory: () => string, env: NodeJS.ProcessEnv) {
  const args = object(input);
  if (!args || Object.keys(args).some(key => !Object.hasOwn(properties, key))) throw new RuntimeError('Invalid Relay start arguments.');
  const { prompt, model, reasoning_effort: effort, timeout_seconds: timeout, idempotency_key: key } = args;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0') || Buffer.byteLength(prompt) > maxBytes) {
    throw new RuntimeError(`Relay requires a non-empty prompt of at most ${maxBytes} UTF-8 bytes.`);
  }
  if ((model !== undefined && (typeof model !== 'string' || !relayModelPattern.test(model))) ||
      (effort !== undefined && (typeof effort !== 'string' || !adapter.reasoningEfforts.includes(effort)))) {
    throw new RuntimeError('Invalid Relay model or reasoning effort.');
  }
  if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) ||
      timeout < 0 || timeout > maxRelayTimeoutSeconds)) throw new RuntimeError('Invalid Relay timeout.');
  if (key !== undefined && (typeof key !== 'string' || !relayIdempotencyKeyPattern.test(key))) {
    throw new RuntimeError('Invalid Relay idempotency key.');
  }
  const workspace = workspaceArgument(args.working_directory, currentDirectory);
  const parentProvider = isProvider(env.AGENTDECK_PARENT_PROVIDER) ? env.AGENTDECK_PARENT_PROVIDER : undefined;
  const parentSessionId = eventIdentifier(env.AGENTDECK_PARENT_SESSION_ID);
  const parentJobId = relayJobIdentifier(env.AGENTDECK_RELAY_JOB_ID ?? env.AGENTDECK_PARENT_JOB_ID);
  return {
    args, prompt, overrides: { ...(model && { model }), ...(effort && { reasoningEffort: effort }) },
    job: { workspace, provider: adapter.provider, timeoutSeconds: timeout ?? 0,
      ...(key && { idempotencyKey: key }), ...(parentProvider && { parentProvider }),
      ...(parentSessionId && { parentSessionId }), ...(parentJobId && { parentJobId }) },
  };
}

export class RelayCancelTool {
  readonly definition;

  constructor(
    route: RelayRoute,
    private readonly provider: RelayProvider,
    private readonly jobs: Pick<DurableRelayJobs, 'requestCancellation'>,
    private readonly currentDirectory = () => process.cwd(),
  ) {
    this.definition = {
      name: `ask_${route}_job_cancel`,
      description: 'Request cancellation of an AgentDeck Relay job in this workspace. Check the job status for its final outcome.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', pattern: '^[a-f0-9]{16}$' },
          working_directory: workspaceProperty,
        },
        required: ['job_id'],
        additionalProperties: false,
      },
    };
  }

  async run(input: unknown) {
    const args = object(input);
    const id = relayJobIdentifier(args?.job_id);
    if (!args || !id || Object.keys(args).some(key => !Object.hasOwn(this.definition.inputSchema.properties, key))) {
      throw new RuntimeError('Invalid Relay cancellation arguments.');
    }
    const workspace = workspaceArgument(args.working_directory, this.currentDirectory);
    const result = await this.jobs.requestCancellation(workspace, id, this.provider);
    return { job_id: result.jobId, cancellation_requested: result.cancellationRequested };
  }
}

export class RelayRecoverTool {
  readonly definition = {
    name: 'crew_job_recover',
    description: 'Recover a Relay job after its runner exits and worker containment is verified empty. Scope is this provider and workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', pattern: '^[a-f0-9]{16}$' },
        working_directory: workspaceProperty,
      },
      required: ['job_id'],
      additionalProperties: false,
    },
  };

  constructor(
    private readonly provider: RelayProvider,
    private readonly jobs: Pick<DurableRelayJobs, 'recover'>,
    private readonly currentDirectory = () => process.cwd(),
  ) {}

  async run(input: unknown) {
    const args = object(input);
    const id = relayJobIdentifier(args?.job_id);
    if (!args || !id || Object.keys(args).some(key => !Object.hasOwn(this.definition.inputSchema.properties, key))) {
      throw new RuntimeError('Invalid Relay recovery arguments.');
    }
    return this.jobs.recover(workspaceArgument(args.working_directory, this.currentDirectory), id, this.provider);
  }
}

export function workspaceArgument(value: unknown, currentDirectory: () => string): string {
  if (value === undefined) return currentDirectory();
  if (typeof value !== 'string') throw new RuntimeError('The Relay working directory must be a string.');
  return value;
}
