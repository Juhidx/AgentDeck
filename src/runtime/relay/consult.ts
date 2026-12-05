import { setTimeout } from 'node:timers/promises';
import { relayJobIdentifier } from '../../shared/events';
import { isRelayTerminalStatus, type RelayRoute } from '../../shared/relay';
import { object, RuntimeError } from '../files';
import type { RelayStartTool, RelayWriteStartTool } from './job-tools';
import type { RelayStatusTool } from './status';

const maxWaitingConsults = 8;
const consultPollMs = 500;

type ConsultStart = Pick<RelayStartTool, 'definition' | 'run'> | Pick<RelayWriteStartTool, 'definition' | 'run'>;

export class RelayConsultSlots {
  private active = 0;

  acquire(): () => void {
    if (this.active >= maxWaitingConsults) throw new RuntimeError('Too many waiting Relay consultations. Use the durable start tool.');
    this.active++;
    return () => { this.active--; };
  }
}

/** Waits for the durable job while its independent runner owns the worker lifecycle. */
export class RelayConsultTool {
  readonly cancellable = true;
  readonly definition;

  constructor(
    route: RelayRoute,
    private readonly start: ConsultStart,
    private readonly status: Pick<RelayStatusTool, 'readJob'>,
    private readonly currentDirectory = () => process.cwd(),
    private readonly mode: 'read' | 'write' = 'read',
    private readonly slots = new RelayConsultSlots(),
  ) {
    this.definition = {
      ...start.definition,
      name: mode === 'write' ? `ask_${route}_write` : `ask_${route}`,
      description: mode === 'write'
        ? 'Run a staged Windows Relay write and wait for its result. Returns the job and stage IDs for a separate review and apply.'
        : 'Run a read-only Relay consultation and wait for its result. For long work, use the durable start tool to receive the job ID immediately.',
    };
  }

  async run(input: unknown, signal: AbortSignal) {
    signal.throwIfAborted();
    const release = this.slots.acquire();
    try {
      const submitted = await this.start.run(input);
      const { job_id: jobId } = submitted;
      const stageId = 'stage_id' in submitted ? relayJobIdentifier(submitted.stage_id) : undefined;
      if (this.mode === 'write' && !stageId) throw new RuntimeError('The Relay write did not publish a stage ID.');
      const workspace = object(input)?.working_directory;
      const directory = typeof workspace === 'string' ? workspace : this.currentDirectory();
      for (;;) {
        signal.throwIfAborted();
        const job = await this.status.readJob(directory, jobId);
        signal.throwIfAborted();
        if (isRelayTerminalStatus(job.status) || job.status === 'runner_lost') {
          if (stageId && job.stageId !== stageId) throw new RuntimeError('The Relay write result does not match its stage.');
          const ids = { job_id: jobId, ...(stageId && { stage_id: stageId }) };
          const receipt = { ...job, ...ids };
          if (job.status !== 'completed') return receipt;
          // A log read failure must not hide the receipt for an existing job.
          const answer = await this.status.readJob(directory, jobId, true).catch(() => undefined);
          signal.throwIfAborted();
          if (!answer) return { ...receipt, output_unavailable: true };
          if (stageId && answer.stageId !== stageId) throw new RuntimeError('The Relay write result does not match its stage.');
          return { ...answer, ...ids };
        }
        await setTimeout(consultPollMs, undefined, { signal });
      }
    } finally {
      release();
    }
  }
}
