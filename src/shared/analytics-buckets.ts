import type { ProjectUsageAggregate, UtcBucketAggregate } from './analytics';

const counts = ['turns', 'sessions', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'pricedTokens', 'totalTokens'] as const;
export const optionalUsageCounts = ['cacheWrite5mTokens', 'cacheWrite1hTokens', 'cacheWriteUnknownTokens', 'reasoningTokens',
  'toolCalls', 'patchCalls', 'postPatchToolCalls', 'compactions'] as const;

export function emptyUsageBucket(): UtcBucketAggregate {
  return {
    turns: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    pricedTokens: 0, totalTokens: 0, costUsd: 0, byModel: {},
  };
}

export interface BucketInputStats {
  freshInput: number;
  cacheRead: number;
  cacheWrite: number;
  totalInput: number;
  cacheHitRatio: number;
}

export function cacheWriteTokens(usage: UtcBucketAggregate): number {
  return (usage.cacheWrite5mTokens ?? 0) + (usage.cacheWrite1hTokens ?? 0) + (usage.cacheWriteUnknownTokens ?? 0);
}

/**
 * Derives canonical input token statistics regardless of provider-native
 * `inputTokens` semantics (Codex includes `cacheReadTokens`; Claude and
 * Antigravity store fresh input only).
 */
export function bucketInputStats(usage: UtcBucketAggregate): BucketInputStats {
  const cacheWrite = cacheWriteTokens(usage);
  const cacheRead = usage.cacheReadTokens;
  const freshInput = Math.max(0, usage.totalTokens - usage.outputTokens - cacheRead - cacheWrite);
  const totalInput = freshInput + cacheRead + cacheWrite;
  const cacheHitRatio = totalInput > 0 ? Math.round((cacheRead / totalInput) * 1000) / 10 : 0;
  return { freshInput, cacheRead, cacheWrite, totalInput, cacheHitRatio };
}

export function mergeUsageBucket(target: UtcBucketAggregate, source: UtcBucketAggregate): void {
  for (const key of counts) target[key] += source[key];
  for (const key of optionalUsageCounts) {
    const count = source[key];
    if (count !== undefined) target[key] = (target[key] ?? 0) + count;
  }
  target.costUsd += source.costUsd;
  for (const [model, usage] of Object.entries(source.byModel)) addModelUsage(target, model, usage);
  for (const [handle, usage] of Object.entries(source.byProjectHandle ?? {})) addProjectUsage(target, handle, usage);
  for (const [handle, usage] of Object.entries(source.portableByProjectHandle ?? {})) addPortableProjectUsage(target, handle, usage);
}

function mergeProjectEntry(
  projects: Record<string, ProjectUsageAggregate>,
  handle: string,
  usage: ProjectUsageAggregate,
): void {
  const previous = Object.hasOwn(projects, handle) ? projects[handle] : undefined;
  if (!previous) {
    Object.defineProperty(projects, handle, { configurable: true, enumerable: true, writable: true, value: { ...usage } });
    return;
  }
  previous.tokens += usage.tokens;
  previous.turns += usage.turns;
  previous.costUsd += usage.costUsd;
  if (usage.pricedTokens !== undefined) previous.pricedTokens = (previous.pricedTokens ?? 0) + usage.pricedTokens;
  if (usage.portableKey && !previous.portableKey) previous.portableKey = usage.portableKey;
}

export function addProjectUsage(bucket: UtcBucketAggregate, handle: string, usage: ProjectUsageAggregate): void {
  mergeProjectEntry(bucket.byProjectHandle ??= {}, handle, usage);
}

export function addPortableProjectUsage(bucket: UtcBucketAggregate, handle: string, usage: ProjectUsageAggregate): void {
  mergeProjectEntry(bucket.portableByProjectHandle ??= {}, handle, usage);
}

export function addModelUsage(bucket: UtcBucketAggregate, model: string, usage: UtcBucketAggregate['byModel'][string]): void {
  const previous = Object.hasOwn(bucket.byModel, model) ? bucket.byModel[model] : undefined;
  if (!previous) {
    bucket.byModel[model] = {
      ...usage,
      ...(usage.efforts && { efforts: { ...usage.efforts } }),
      ...(usage.pricingTokens && { pricingTokens: { ...usage.pricingTokens } }),
    };
    return;
  }
  const previousTokens = previous.tokens;
  previous.tokens += usage.tokens;
  previous.turns += usage.turns;
  previous.costUsd += usage.costUsd;
  if (usage.pricingTokens) {
    const pricing = previous.pricingTokens ??= { freshInput: 0, cacheRead: 0, output: 0 };
    pricing.freshInput += usage.pricingTokens.freshInput;
    pricing.cacheRead += usage.pricingTokens.cacheRead;
    pricing.output += usage.pricingTokens.output;
    if (usage.pricingTokens.cacheWrite5m !== undefined) {
      pricing.cacheWrite5m = (pricing.cacheWrite5m ?? 0) + usage.pricingTokens.cacheWrite5m;
    }
    if (usage.pricingTokens.cacheWrite1h !== undefined) {
      pricing.cacheWrite1h = (pricing.cacheWrite1h ?? 0) + usage.pricingTokens.cacheWrite1h;
    }
  }
  mergeModelEfforts(previous, previousTokens, usage);
}

function addEffortTokens(efforts: Map<string, number>, label: string, tokens: number): void {
  if (!label || label === '__proto__' || tokens <= 0) return;
  efforts.set(label, (efforts.get(label) ?? 0) + tokens);
}

function mergeModelEfforts(
  previous: UtcBucketAggregate['byModel'][string],
  previousTokens: number,
  usage: UtcBucketAggregate['byModel'][string],
): void {
  if (!previous.efforts && !usage.efforts && previous.effort === usage.effort) return;
  const efforts = new Map<string, number>();
  if (previous.efforts) {
    for (const [label, tokens] of Object.entries(previous.efforts)) addEffortTokens(efforts, label, tokens);
  } else if (previous.effort) {
    addEffortTokens(efforts, previous.effort, previousTokens);
  }
  if (usage.efforts) {
    for (const [label, tokens] of Object.entries(usage.efforts)) addEffortTokens(efforts, label, tokens);
  } else if (usage.effort) {
    addEffortTokens(efforts, usage.effort, usage.tokens);
  }
  if (efforts.size > 0) {
    const record: Record<string, number> = {};
    for (const [label, tokens] of efforts) {
      Object.defineProperty(record, label, { configurable: true, enumerable: true, writable: true, value: tokens });
    }
    previous.efforts = record;
  }
  if (previous.effort !== usage.effort) delete previous.effort;
}
