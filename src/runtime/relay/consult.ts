import { setTimeout } from 'node:timers/promises';
import { isRelayTerminalStatus, type RelayRoute } from '../../shared/relay';
import { object, RuntimeError } from '../files';
import type { RelayStartTool } from './job-tools';
import type { RelayStatusTool } from './status';

const maxWaitingConsults = 8;
const consultPollMs = 500;

/** Waits for the durable job while its independent runner owns the worker lifecycle. */
export class RelayConsultTool {
  readonly definition;
  private active = 0;

  constructor(
    route: RelayRoute,
    private readonly start: Pick<RelayStartTool, 'definition' | 'run'>,
    private readonly status: Pick<RelayStatusTool, 'readJob'>,
    private readonly currentDirectory = () => process.cwd(),
  ) {
    this.definition = {
      ...start.definition,
      name: `ask_${route}`,
      description: 'Run a read-only Relay consultation and wait for its result. For long work, use the durable start tool to receive the job ID immediately.',
    };
  }

  async run(input: unknown, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.active >= maxWaitingConsults) throw new RuntimeError('Too many waiting Relay consultations. Use the durable start tool.');
    this.active++;
    try {
      const { job_id: jobId } = await this.start.run(input);
      const workspace = object(input)?.working_directory;
      const directory = typeof workspace === 'string' ? workspace : this.currentDirectory();
      for (;;) {
        signal.throwIfAborted();
        const job = await this.status.readJob(directory, jobId, true);
        signal.throwIfAborted();
        if (isRelayTerminalStatus(job.status) || job.status === 'runner_lost') return job;
        await setTimeout(consultPollMs, undefined, { signal });
      }
    } finally {
      this.active--;
    }
  }
}
