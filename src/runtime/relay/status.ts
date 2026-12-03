import { relayJobIdentifier } from '../../shared/events';
import type { RelayProvider } from '../../shared/relay';
import { object, RuntimeError } from '../files';
import { FleetJobReader } from '../sources/fleet';

const relayRoutes = {
  codex: 'codex',
  claude: 'claude',
  agy: 'antigravity',
  copilot: 'copilot',
  kimi: 'kimi',
} as const satisfies Record<string, RelayProvider>;

export type RelayRoute = keyof typeof relayRoutes;

export function isRelayRoute(value: string | undefined): value is RelayRoute {
  return value !== undefined && Object.hasOwn(relayRoutes, value);
}

export class RelayStatusTool {
  readonly definition;

  constructor(
    private readonly route: RelayRoute,
    private readonly fleet: Pick<FleetJobReader, 'readRelayJobs'> = new FleetJobReader(),
    private readonly currentDirectory = () => process.cwd(),
  ) {
    this.definition = {
      name: `ask_${route}_job_status`,
      description: 'Read published durable job summaries for this provider in a local workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', pattern: '^[a-f0-9]{16}$', description: 'Omit to list recent jobs.' },
          working_directory: { type: 'string', description: 'Absolute workspace directory. Defaults to the server working directory.' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    };
  }

  async read(input: unknown) {
    const args = input === undefined ? {} : object(input);
    if (!args || Object.keys(args).some(key => key !== 'job_id' && key !== 'working_directory')) {
      throw new RuntimeError('Only job_id and working_directory are accepted.');
    }
    const { working_directory: workspace, job_id: id } = args;
    if (workspace !== undefined && typeof workspace !== 'string') throw new RuntimeError('The Relay working directory must be a string.');
    const jobId = relayJobIdentifier(id);
    if (id !== undefined && !jobId) throw new RuntimeError('The Relay job ID must contain 16 lowercase hexadecimal characters.');
    const provider = relayRoutes[this.route];
    const jobs = await this.fleet.readRelayJobs({ provider, workspace: workspace ?? this.currentDirectory(), ...(jobId && { jobId }) });
    if (jobId) {
      const job = jobs[0];
      if (!job) throw new RuntimeError('No published Relay job matches this ID, workspace, and provider.');
      return job;
    }
    return { provider, jobs };
  }
}
