import type { AntigravityIndexedStep } from '../../shared/analytics';
import { antigravityOwner } from '../portable-owner';
import { object, zonedIsoTimestamp } from '../../shared/validation';
import { redactCredentials } from '../private-text';
import { antigravityModel, antigravityTokenCount, antigravityUsageFields } from '../sources/antigravity-usage';
import { modelId } from './pricing-rates';

export function decodeAntigravityStep(line: Buffer): AntigravityIndexedStep | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.toString('utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  const row = object(parsed);
  if (!row || (row.type !== 'PLANNER_RESPONSE' && row.type !== 'CHECKPOINT')) return;
  const step = antigravityTokenCount(row.step_index);
  const observedAt = zonedIsoTimestamp(row.created_at);
  if (step === undefined || !observedAt) return;
  const { freshInput, cacheRead, output } = antigravityUsageFields(row);
  if (row.type !== 'CHECKPOINT' && freshInput === undefined && cacheRead === undefined && output === undefined) return;
  const tokens = [freshInput ?? 0, cacheRead ?? 0, output ?? 0] as const;
  if (!Number.isSafeInteger(tokens[0] + tokens[1] + tokens[2])) return;
  const context = antigravityModel(row);
  const portableOwner = antigravityOwner(row.oauth_sub);
  return { step, observedAt, tokens, checkpoint: row.type === 'CHECKPOINT', ...(portableOwner && { portableOwner }), ...(context && antigravityModelId(context.model) && context) };
}

export function antigravityModelId(model: string): boolean {
  // Provider-qualified model IDs are supported. Filesystem paths and credentials are not model labels.
  return modelId(model) && /^(?:(?:google|anthropic|openai|vertex_ai)\/)?[a-z\d][a-z\d._-]*$/i.test(model) &&
    redactCredentials(model) === model;
}
