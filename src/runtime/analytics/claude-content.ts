import type { ClaudeContentAttribution, ClaudeContentBucket, ClaudeIndexedInput, ClaudeOutputContent } from '../../shared/analytics';
import { object } from '../../shared/validation';

function textTokens(value: unknown): number {
  return typeof value === 'string' ? Math.ceil(Buffer.byteLength(value) / 4) : 0;
}

function toolResultTokens(value: unknown): number {
  if (!Array.isArray(value)) return textTokens(value);
  return value.reduce<number>((total, entry: unknown) => {
    const block = object(entry);
    return total + (block?.type === 'text' ? textTokens(block.text) : 0);
  }, 0);
}

function toolInputTokens(value: unknown): number {
  try {
    return textTokens(JSON.stringify(value));
  } catch (error) {
    // Extremely deep JSON can be read but cannot be serialized by V8.
    if (error instanceof RangeError) return 0;
    throw error;
  }
}

export function claudeInputContent(value: unknown): ClaudeIndexedInput['tokens'] {
  if (!Array.isArray(value)) return [textTokens(value), 0];
  let prompts = 0;
  let toolResults = 0;
  for (const entry of value as unknown[]) {
    const block = object(entry);
    if (block?.type === 'text') prompts += textTokens(block.text);
    if (block?.type === 'tool_result') toolResults += toolResultTokens(block.content);
  }
  return [prompts, toolResults];
}

export function claudeOutputContent(value: unknown): ClaudeOutputContent | undefined {
  if (!Array.isArray(value)) return;
  let text = 0;
  let thinking = 0;
  let tools = 0;
  let skills = 0;
  for (const entry of value as unknown[]) {
    const block = object(entry);
    if (block?.type === 'text') text += textTokens(block.text);
    if (block?.type === 'thinking') thinking += textTokens(block.thinking);
    if (block?.type === 'tool_use' || block?.type === 'server_tool_use') {
      const tokens = toolInputTokens(block.input);
      if (block.name === 'Skill') skills += tokens;
      else tools += tokens;
    }
  }
  if (text || thinking || tools || skills) return [text, thinking, tools, skills];
}

export function mergeClaudeOutput(left?: ClaudeOutputContent, right?: ClaudeOutputContent): ClaudeOutputContent | undefined {
  if (!left || !right) return left ?? right;
  // Streaming fragments and copied responses may repeat blocks.
  return [Math.max(left[0], right[0]), Math.max(left[1], right[1]), Math.max(left[2], right[2]), Math.max(left[3], right[3])];
}

const emptyBucket = (): ClaudeContentBucket => ({
  prompts: 0, toolResults: 0, assistantText: 0, thinking: 0, toolCalls: 0, skills: 0, billedInput: 0, billedOutput: 0,
});

export class ClaudeContentProjection {
  private readonly inputs = new Map<string, { input: ClaudeIndexedInput; timeKey: string }>();
  private readonly output = new Map<string, ClaudeOutputContent>();
  private readonly buckets: Record<string, ClaudeContentBucket> = {};

  recordInput(input: ClaudeIndexedInput, timeKey: string): void {
    const previous = this.inputs.get(input.event);
    const preferred = preferredClaudeInput(previous?.input, input);
    if (preferred === input) this.inputs.set(input.event, { input, timeKey });
  }

  recordOutput(key: string, value: ClaudeOutputContent | undefined): void {
    if (!value) return;
    this.output.set(key, mergeClaudeOutput(this.output.get(key), value) ?? value);
  }

  addBilled(key: string, timeKey: string, input: number, output: number): void {
    const bucket = this.bucket(timeKey);
    const measured = this.output.get(key);
    if (measured) {
      bucket.assistantText += measured[0];
      bucket.thinking += measured[1];
      bucket.toolCalls += measured[2];
      bucket.skills += measured[3];
    }
    bucket.billedInput += input;
    bucket.billedOutput += output;
  }

  project(calibrated: boolean): ClaudeContentAttribution {
    const buckets: Record<string, ClaudeContentBucket> = {};
    for (const [key, bucket] of Object.entries(this.buckets)) buckets[key] = { ...bucket };
    for (const { input, timeKey } of this.inputs.values()) {
      const bucket = buckets[timeKey] ??= emptyBucket();
      bucket.prompts += input.tokens[0];
      bucket.toolResults += input.tokens[1];
    }
    const total = emptyBucket();
    for (const bucket of Object.values(buckets)) {
      for (const key of Object.keys(total) as (keyof ClaudeContentBucket)[]) total[key] += bucket[key];
    }
    const { billedInput, billedOutput, ...measured } = total;
    const input = fit([measured.prompts, measured.toolResults], billedInput, calibrated);
    const output = fit([measured.assistantText, measured.thinking, measured.toolCalls, measured.skills], billedOutput, calibrated);
    const attributed = [...input, ...output].reduce((sum, tokens) => sum + tokens, 0);
    const totalTokens = calibrated ? billedInput + billedOutput : attributed;
    return { buckets, calibrated, totalTokens, categories: {
      prompts: input[0] ?? 0, toolResults: input[1] ?? 0, assistantText: output[0] ?? 0, thinking: output[1] ?? 0,
      toolCalls: output[2] ?? 0, skills: output[3] ?? 0, frameworkOverhead: Math.max(0, totalTokens - attributed),
    } };
  }

  private bucket(timeKey: string): ClaudeContentBucket {
    return this.buckets[timeKey] ??= emptyBucket();
  }
}

export function preferredClaudeInput(previous: ClaudeIndexedInput | undefined, input: ClaudeIndexedInput): ClaudeIndexedInput {
  if (!previous) return input;
  const [prompts, results] = input.tokens;
  const [oldPrompts, oldResults] = previous.tokens;
  const difference = prompts + results - oldPrompts - oldResults;
  if (difference > 0 || (difference === 0 && (input.observedAt < previous.observedAt ||
      (input.observedAt === previous.observedAt && prompts > oldPrompts)))) return input;
  return previous;
}

function fit(estimates: readonly number[], budget: number, calibrated: boolean): readonly number[] {
  const estimated = estimates.reduce((total, value) => total + value, 0);
  if (!calibrated || estimated <= budget) return estimates;
  // Rounded cumulative boundaries give disjoint integer shares that sum to the budget.
  let cumulative = 0;
  let assigned = 0;
  return estimates.map(estimate => {
    cumulative += estimate;
    const next = Math.round(cumulative / estimated * budget);
    const share = next - assigned;
    assigned = next;
    return share;
  });
}
