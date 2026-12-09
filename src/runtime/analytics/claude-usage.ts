import { createHmac } from 'node:crypto';
import type { ClaudeIndexedUsage, ClaudeProjectAttribution } from '../../shared/analytics';
import { eventIdentifier } from '../../shared/events';
import { object, zonedIsoTimestamp } from '../../shared/validation';
import { modelId } from './pricing-rates';
import type { ClaudeProjectResolver } from './claude-projects';

export class ClaudeUsageDecoder {
  private readonly projects: Record<string, ClaudeProjectAttribution> = {};

  constructor(private readonly namespace: string, private readonly resolver: ClaudeProjectResolver) {}

  projectAttribution(): Readonly<Record<string, ClaudeProjectAttribution>> {
    return this.projects;
  }

  decode(line: Buffer): ClaudeIndexedUsage | undefined {
    let value: unknown;
    try {
      value = JSON.parse(line.toString('utf8'));
    } catch (error) {
      if (error instanceof SyntaxError) return;
      throw error;
    }

    const record = object(value);
    if (record?.type !== 'assistant') return;
    const message = object(record.message);
    const id = eventIdentifier(message?.id);
    const observedAt = zonedIsoTimestamp(record.timestamp);
    const usage = object(message?.usage);
    if (!id || !observedAt || !usage) return;

    const breakdown = object(usage.cache_creation);
    const write5m = tokenCount(breakdown?.ephemeral_5m_input_tokens);
    const write1h = tokenCount(breakdown?.ephemeral_1h_input_tokens);
    const unknownWrite = Math.max(0, tokenCount(usage.cache_creation_input_tokens) - write5m - write1h);
    const tokens = [tokenCount(usage.input_tokens), tokenCount(usage.cache_read_input_tokens),
      tokenCount(usage.output_tokens), write5m, write1h, unknownWrite] as const;
    const total = tokens.reduce((sum, count) => sum + count, 0);
    if (!total || !Number.isSafeInteger(total)) return;
    const request = eventIdentifier(record.requestId);
    const session = eventIdentifier(record.sessionId);
    const model = message?.model;
    const project = this.resolver.resolve(record.cwd);
    if (project) this.projects[project.handle] = project.attribution;
    return {
      message: this.handle('message', id), observedAt, tokens,
      ...(request && { request: this.handle('request', request) }),
      ...(session && { session: this.handle('session', session) }),
      ...(project && { project: project.handle }),
      ...(typeof model === 'string' && modelId(model) && !/^[a-z]:\//i.test(model) && { model }),
    };
  }

  private handle(kind: string, value: string): string {
    return createHmac('sha256', this.namespace).update(kind).update('\0').update(value).digest('hex').slice(0, 32);
  }
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
