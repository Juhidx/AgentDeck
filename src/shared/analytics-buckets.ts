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

export function mergeUsageBucket(target: UtcBucketAggregate, source: UtcBucketAggregate): void {
  for (const key of counts) target[key] += source[key];
  for (const key of optionalUsageCounts) {
    const count = source[key];
    if (count !== undefined) target[key] = (target[key] ?? 0) + count;
  }
  target.costUsd += source.costUsd;
  for (const [model, usage] of Object.entries(source.byModel)) addModelUsage(target, model, usage);
  for (const [handle, usage] of Object.entries(source.byProjectHandle ?? {})) addProjectUsage(target, handle, usage);
}

export function addProjectUsage(bucket: UtcBucketAggregate, handle: string, usage: ProjectUsageAggregate): void {
  const projects = bucket.byProjectHandle ??= {};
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

export function addModelUsage(bucket: UtcBucketAggregate, model: string, usage: UtcBucketAggregate['byModel'][string]): void {
  const previous = Object.hasOwn(bucket.byModel, model) ? bucket.byModel[model] : undefined;
  if (!previous) {
    bucket.byModel[model] = { ...usage, ...(usage.pricingTokens && { pricingTokens: { ...usage.pricingTokens } }) };
    return;
  }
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
  if (previous.effort !== usage.effort) delete previous.effort;
}
