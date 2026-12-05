import { relayJobIdentifier } from '../../shared/events';
import { providerForRoute, type RelayRoute } from '../../shared/relay';
import { object, RuntimeError } from '../files';
import { FleetJobReader } from '../sources/fleet';
import type { DurableRelayJobs } from './durable-jobs';

export class RelayStatusTool {
  readonly definition;

  constructor(
    private readonly route: RelayRoute,
    private readonly fleet: Pick<FleetJobReader, 'readRelayJobs'> = new FleetJobReader(),
    private readonly currentDirectory = () => process.cwd(),
    private readonly results?: Pick<DurableRelayJobs, 'readOutput'>,
  ) {
    this.definition = {
      name: `ask_${route}_job_status`,
      description: 'Read published durable job summaries for this provider in a local workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', pattern: '^[a-f0-9]{16}$', description: 'Omit to list recent jobs.' },
          working_directory: { type: 'string', description: 'Absolute workspace directory. Defaults to the server working directory.' },
          ...(results && { include_output: { type: 'boolean', description: 'Include the bounded output from a completed AgentDeck job.' } }),
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    };
  }

  async run(input: unknown) {
    const args = input === undefined ? {} : object(input);
    if (!args || Object.keys(args).some(key => !Object.hasOwn(this.definition.inputSchema.properties, key))) {
      throw new RuntimeError('Invalid Relay status arguments.');
    }
    const { working_directory: workspace, job_id: id, include_output: output } = args;
    if (workspace !== undefined && typeof workspace !== 'string') throw new RuntimeError('The Relay working directory must be a string.');
    const jobId = relayJobIdentifier(id);
    if (id !== undefined && !jobId) throw new RuntimeError('The Relay job ID must contain 16 lowercase hexadecimal characters.');
    if (output !== undefined && (typeof output !== 'boolean' || (output && !jobId))) {
      throw new RuntimeError('Relay output requires a job ID and a boolean include_output value.');
    }
    const directory = workspace ?? this.currentDirectory();
    if (jobId) return this.readJob(directory, jobId, output === true);
    const provider = providerForRoute(this.route);
    return { provider, jobs: await this.fleet.readRelayJobs({ provider, workspace: directory }) };
  }

  async readJob(directory: string, jobId: string, includeOutput = false) {
    const provider = providerForRoute(this.route);
    const [job] = await this.fleet.readRelayJobs({ provider, workspace: directory, jobId });
    if (!job) throw new RuntimeError('No published Relay job matches this ID, workspace, and provider.');
    if (includeOutput && job.status === 'completed') {
      if (!this.results) return job;
      const answer = await this.results.readOutput(directory, jobId, provider).catch(() => undefined);
      return answer ? { ...job, ...answer } : { ...job, output_unavailable: true };
    }
    return job;
  }
}
