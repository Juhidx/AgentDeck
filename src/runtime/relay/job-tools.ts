import { eventIdentifier, isProvider, relayJobIdentifier } from '../../shared/events';
import { maxRelayPromptBytes, type RelayProvider, type RelayRoute } from '../../shared/relay';
import { object, RuntimeError } from '../files';
import { DurableRelayJobs, maxRelayTimeoutSeconds, relayIdempotencyKeyPattern } from './durable-jobs';
import type { RelayProviderAdapter } from './provider-adapters';

export const workspaceProperty = { type: 'string', description: 'Absolute workspace directory. Defaults to the server working directory.' };
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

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
        properties: {
          prompt: {
            type: 'string', minLength: 1, maxLength: this.maxPromptBytes,
            description: `A non-empty prompt of at most ${this.maxPromptBytes} UTF-8 bytes.`,
          },
          working_directory: workspaceProperty,
          model: { type: 'string', pattern: modelPattern.source },
          reasoning_effort: { type: 'string', enum: adapter.reasoningEfforts },
          timeout_seconds: { type: 'integer', minimum: 0, maximum: maxRelayTimeoutSeconds, default: 0 },
          idempotency_key: { type: 'string', pattern: relayIdempotencyKeyPattern.source },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
    };
  }

  async run(input: unknown) {
    const args = object(input);
    if (!args || Object.keys(args).some(key => !Object.hasOwn(this.definition.inputSchema.properties, key))) {
      throw new RuntimeError('Invalid Relay start arguments.');
    }
    const { prompt, model, reasoning_effort: effort, timeout_seconds: timeout, idempotency_key: key } = args;
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0') || Buffer.byteLength(prompt) > this.maxPromptBytes) {
      throw new RuntimeError(`Relay requires a non-empty prompt of at most ${this.maxPromptBytes} UTF-8 bytes.`);
    }
    if ((model !== undefined && (typeof model !== 'string' || !modelPattern.test(model))) ||
        (effort !== undefined && (typeof effort !== 'string' || !this.adapter.reasoningEfforts.includes(effort)))) {
      throw new RuntimeError('Invalid Relay model or reasoning effort.');
    }
    if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) ||
        timeout < 0 || timeout > maxRelayTimeoutSeconds)) throw new RuntimeError('Invalid Relay timeout.');
    if (key !== undefined && (typeof key !== 'string' || !relayIdempotencyKeyPattern.test(key))) {
      throw new RuntimeError('Invalid Relay idempotency key.');
    }

    const workspace = workspaceArgument(args.working_directory, this.currentDirectory);
    const command = await this.adapter.prepare({ ...(model && { model }), ...(effort && { reasoningEffort: effort }) });
    const parentProvider = isProvider(this.env.AGENTDECK_PARENT_PROVIDER) ? this.env.AGENTDECK_PARENT_PROVIDER : undefined;
    const parentSessionId = eventIdentifier(this.env.AGENTDECK_PARENT_SESSION_ID);
    const parentJobId = relayJobIdentifier(this.env.AGENTDECK_RELAY_JOB_ID ?? this.env.AGENTDECK_PARENT_JOB_ID);
    const jobId = await this.jobs.submit({
      workspace, provider: this.adapter.provider, ...command, input: this.adapter.framePrompt?.(prompt) ?? prompt,
      timeoutSeconds: timeout ?? 0,
      ...(key && { idempotencyKey: key }), ...(parentProvider && { parentProvider }),
      ...(parentSessionId && { parentSessionId }), ...(parentJobId && { parentJobId }),
    });
    return { job_id: jobId };
  }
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
