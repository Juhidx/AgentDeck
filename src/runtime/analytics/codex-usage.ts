import { createHash } from 'node:crypto';
import type { CodexAnalyticsResume } from '../../shared/analytics';
import { object, zonedIsoTimestamp } from '../../shared/validation';
import { modelId } from './pricing-rates';

export interface CodexUsageRecord {
  observedAt: string;
  model?: string;
  effort?: string;
  inputTokens: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  startsTurn?: true;
}

function safeCount(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
}

function tokenVector(raw: unknown) {
  const usage = object(raw);
  const input = safeCount(usage?.input_tokens);
  const output = safeCount(usage?.output_tokens);
  if (input === undefined || output === undefined || !Number.isSafeInteger(input + output)) return;
  return [input, Math.min(input, safeCount(usage?.cached_input_tokens) ?? 0), output,
    Math.min(output, safeCount(usage?.reasoning_output_tokens) ?? 0)] as const;
}

function tag(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value === 'string' && pattern.test(value)) return value;
}

function readRecord(line: Buffer) {
  try {
    return object(JSON.parse(line.toString('utf8')));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

export class CodexUsageDecoder {
  private context: CodexAnalyticsResume['context'];
  private readonly replayKeys: Set<string>;
  private countedTurn: string | undefined;

  constructor(previous: CodexAnalyticsResume = {}) {
    this.context = previous.context;
    this.replayKeys = new Set(previous.recentReplayKeys);
    this.countedTurn = previous.countedTurn;
  }

  state(): CodexAnalyticsResume {
    return {
      ...(this.context && { context: this.context }),
      ...(this.replayKeys.size > 0 && { recentReplayKeys: [...this.replayKeys] }),
      ...(this.countedTurn && { countedTurn: this.countedTurn }),
    };
  }

  decode(line: Buffer): CodexUsageRecord | undefined {
    const record = readRecord(line);
    const payload = object(record?.payload);
    if (record?.type === 'session_meta') {
      this.context = undefined;
      this.replayKeys.clear();
      this.countedTurn = undefined;
    }
    if (!payload) return;
    if (record?.type === 'turn_context') {
      const model = tag(payload.model, /^[a-z\d][a-z\d._-]{0,127}$/i);
      const effort = tag(payload.effort, /^[a-z\d_-]{1,32}$/i);
      // Match the following usage record without retaining the provider's raw ID.
      const turnId = turnHandle(payload.turn_id);
      this.context = { ...(model && modelId(model) && { model }), ...(effort && { effort }), ...(turnId && { turnId }) };
      return;
    }
    if (record?.type !== 'event_msg') return;

    switch (payload.type) {
      case 'task_started': case 'turn_started':
        if (!this.context?.turnId || this.context.turnId !== turnHandle(payload.turn_id)) this.context = undefined;
        return;
      case 'task_complete': case 'turn_complete': case 'turn_aborted':
        this.context = undefined;
        return;
      case 'thread_rolled_back':
        this.context = undefined;
        this.replayKeys.clear();
        this.countedTurn = undefined;
        return;
      case 'token_count':
        return this.readUsage(payload, record.timestamp);
    }
  }

  private readUsage(payload: Record<string, unknown>, timestamp: unknown): CodexUsageRecord | undefined {
    const observedAt = zonedIsoTimestamp(timestamp);
    const info = object(payload.info);
    const last = tokenVector(info?.last_token_usage);
    if (!observedAt || !last) return;

    // The rollout's total_tokens fields are not billable usage. Only use the
    // normalized cumulative counters for replay identity alongside the last delta.
    const totals = tokenVector(info?.total_token_usage);
    const replayKey = fingerprint([totals ?? observedAt, last]);
    if (this.replayKeys.has(replayKey)) return;
    this.replayKeys.add(replayKey);
    const oldest = this.replayKeys.values().next().value;
    if (oldest && this.replayKeys.size > 32) this.replayKeys.delete(oldest);

    const [inputTokens, cacheReadTokens, outputTokens, reasoningTokens] = last;
    const explicitTurn = turnHandle(payload.turn_id);
    const context = !explicitTurn || this.context?.turnId === explicitTurn ? this.context : undefined;
    const turn = explicitTurn ?? context?.turnId;
    const startsTurn = turn !== undefined && turn !== this.countedTurn;
    if (startsTurn) this.countedTurn = turn;
    return {
      observedAt, inputTokens, freshInputTokens: inputTokens - cacheReadTokens, cacheReadTokens, outputTokens, reasoningTokens,
      ...(context?.model && { model: context.model }), ...(context?.effort && { effort: context.effort }),
      ...(startsTurn && { startsTurn: true }),
    };
  }
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
}

function turnHandle(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0 && value.length <= 200) return fingerprint(value);
}
