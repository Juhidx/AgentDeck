import { eventIdentifier, relayJobIdentifier, type AgentEvent } from '../../shared/events';
import { queueDesktopAlert } from '../alerts/desktop';
import { routeAgentEvent } from '../alerts/router';
import { storeEvent } from '../event-store';
import { object, RuntimeError } from '../files';
import { agentDeckHome } from '../paths';
import { relayRunParts } from '../relay-metadata';
import type { RelayMcpTool } from './mcp-tool';
import { readOwnedRun } from './run-record';
import { canonicalDirectory, jobDirectory } from './workspace-paths';

export const copilotNotifyCommand = 'relay-copilot-notify';
export const copilotNotifyServer = 'agentdeck-notify';

const kinds = ['agent.finished', 'agent.failed', 'agent.needsInput'] as const;
type NotifyKind = typeof kinds[number];

export class CopilotNotifyTool implements RelayMcpTool {
  readonly definition = {
    name: 'notify',
    description: 'Report completion, failure, or required input for this Copilot Relay job. Send the kind without private text.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: kinds },
        summary: { type: 'string', maxLength: 500, description: 'Optional summary, ignored by AgentDeck.' },
        sessionId: { type: 'string', minLength: 1, maxLength: 200, pattern: '^[a-zA-Z0-9_.:-]+$',
          description: 'Optional provider session ID, ignored by AgentDeck.' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };

  private readonly deliveries = new Map<NotifyKind, Promise<void>>();

  constructor(private readonly jobId: string, private readonly home = agentDeckHome()) {}

  async run(input: unknown) {
    const args = object(input);
    const kind = kinds.find(value => value === args?.kind);
    if (!args || !kind || Object.keys(args).some(key => !Object.hasOwn(this.definition.inputSchema.properties, key)) ||
        (args.summary !== undefined && (typeof args.summary !== 'string' || args.summary.length > 500)) ||
        (args.sessionId !== undefined && !eventIdentifier(args.sessionId))) {
      throw new RuntimeError('Invalid Copilot Relay notification.');
    }
    if (!this.deliveries.has(kind)) this.deliveries.set(kind, this.publish(kind).catch(() => undefined));
    return { accepted: true };
  }

  async flush(): Promise<void> {
    await Promise.all(this.deliveries.values());
  }

  private async publish(kind: NotifyKind): Promise<void> {
    const event: AgentEvent = {
      provider: 'copilot', kind, occurredAt: new Date().toISOString(), sessionId: this.jobId,
      sourceEvent: 'RelayNotify', dedupeId: `${this.jobId}:${kind}`,
    };
    await storeEvent({ ...event, relayJobId: this.jobId }, this.home);
    // The durable runner owns completion and failure alerts for the same job.
    if (kind !== 'agent.needsInput') return;
    const alert = await routeAgentEvent(event, this.home);
    if (alert?.delivery === 'queued') await queueDesktopAlert(alert.id, this.home);
  }
}

export async function activeCopilotNotifyJob(workspace: string, value: unknown): Promise<string | undefined> {
  const jobId = relayJobIdentifier(value);
  if (!jobId) return;
  const workspaceRoot = await canonicalDirectory(workspace);
  const directory = await jobDirectory(workspaceRoot, [...relayRunParts, jobId], false);
  const run = await readOwnedRun(directory, jobId, 'copilot');
  if (run.status === 'running' || run.status === 'queued') return jobId;
}
