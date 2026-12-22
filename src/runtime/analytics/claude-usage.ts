import type { ClaudeTurnBoundary, ClaudeIndexedInput, ClaudeIndexedUsage, ClaudeProjectAttribution } from '../../shared/analytics';
import { claudeOwner } from '../portable-owner';
import { eventIdentifier } from '../../shared/events';
import { object, zonedIsoTimestamp } from '../../shared/validation';
import { claudeWorkflowSource } from '../sources/claude-source';
import { claudeBranchLabel } from './claude-branch';
import { claudeInputContent, claudeOutputContent } from './claude-content';
import { claudeUsageHandle } from './claude-identities';
import { modelId } from './pricing-rates';
import type { ClaudeProjectResolver } from './claude-projects';
import { AccountOwnershipResolver } from './project-identity';
import type { AnalyticsScannedFile } from './worker-contract';

type ClaudeDecodedRecord = ClaudeIndexedUsage | ClaudeIndexedInput;

export class ClaudeUsageDecoder {
  private readonly projects: Record<string, ClaudeProjectAttribution> = {};
  private readonly workflow?: ClaudeIndexedUsage['workflow'];

  constructor(private readonly namespace: string, private readonly resolver: ClaudeProjectResolver, relativePath: string,
    private readonly analyzeContent = false, private readonly trackTurns = false,
    private turn: ClaudeTurnBoundary | null = null) {
    const source = claudeWorkflowSource(relativePath);
    if (source) {
      // Copies of the same session in another Claude home share the workflow identity.
      const runKey = `${source.session}\0${source.run}`;
      this.workflow = { run: this.handle('workflow', runKey), agent: this.handle('workflow-agent', `${runKey}\0${source.agent}`) };
    }
  }

  checkpoint(decoded: readonly ClaudeDecodedRecord[]): NonNullable<AnalyticsScannedFile['claude']> {
    const records: ClaudeIndexedUsage[] = [];
    const inputs: ClaudeIndexedInput[] = [];
    for (const row of decoded) {
      if ('event' in row) inputs.push(row);
      else records.push(row);
    }
    return { records, projects: this.projects, ...(this.trackTurns && { turn: this.turn }), ...(this.analyzeContent && { inputs }) };
  }

  decode(line: Buffer): ClaudeDecodedRecord | undefined {
    let value: unknown;
    try {
      value = JSON.parse(line.toString('utf8'));
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof RangeError) return;
      throw error;
    }

    const record = object(value);
    if (!record || (record.type !== 'assistant' && record.type !== 'user')) return;
    const message = object(record.message);
    const observedAt = zonedIsoTimestamp(record.timestamp);
    if (record.type === 'user') {
      if (this.trackTurns && !record.isMeta && !record.isCompactSummary && isClaudeUserPrompt(message?.content)) {
        const session = eventIdentifier(record.sessionId);
        const uuid = eventIdentifier(record.uuid);
        this.turn = session && uuid && observedAt ? { session: this.handle('session', session), turn: this.handle('turn', uuid), observedAt } : null;
      }
      return this.analyzeContent && observedAt ? this.decodeInput(record, message?.content, observedAt) : undefined;
    }
    if (!observedAt) return;
    const id = eventIdentifier(message?.id);
    const usage = object(message?.usage);
    if (!id || !usage) return;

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
    const portableOwner = claudeOwner(record.account_uuid ?? record.accountUuid);
    const model = message?.model;
    const outputContent = this.analyzeContent && claudeOutputContent(message?.content);
    const project = this.resolver.resolve(record.cwd);
    const branchLabel = project && claudeBranchLabel(record.gitBranch);
    const branch = project && branchLabel && {
      handle: this.handle('branch', `${project.attribution.repository?.handle ?? project.handle}\0${branchLabel}`),
      label: branchLabel,
    };
    if (project) this.projects[project.handle] = project.attribution;
    return {
      message: this.handle('message', id), observedAt, tokens,
      ...(this.trackTurns && this.turn && session && this.turn.session === this.handle('session', session) && { turn: this.turn }),
      ...(request && { request: this.handle('request', request) }),
      ...(portableOwner && { portableOwner }),
      ...(session && { session: this.handle('session', session), portableSession: AccountOwnershipResolver.entryDigest('claude', session) }),
      ...(project && { project: project.handle }),
      ...(branch && { branch }),
      ...(this.workflow && { workflow: this.workflow }),
      ...(outputContent && { outputContent }),
      ...(typeof model === 'string' && modelId(model) && !/^[a-z]:\//i.test(model) && { model }),
    };
  }

  private decodeInput(record: Record<string, unknown>, content: unknown, observedAt: string): ClaudeIndexedInput | undefined {
    const id = eventIdentifier(record.uuid);
    if (!id || record.isMeta || record.isCompactSummary) return;
    const tokens = claudeInputContent(content);
    if (tokens[0] || tokens[1]) return { event: this.handle('input-event', id), observedAt, tokens };
  }

  private handle(kind: string, value: string): string {
    return claudeUsageHandle(this.namespace, kind, value);
  }
}

// Tool responses continue the preceding prompt, even when accompanied by text.
export function isClaudeUserPrompt(content: unknown): boolean {
  if (typeof content === 'string') return Boolean(content.trim());
  if (!Array.isArray(content)) return false;
  const blocks = content.map(object);
  return !blocks.some(block => block?.type === 'tool_result') &&
    blocks.some(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim());
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
