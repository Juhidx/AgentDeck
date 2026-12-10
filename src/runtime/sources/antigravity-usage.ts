import { numericField, object } from '../../shared/validation';

export function antigravityTokenCount(value: unknown): number | undefined {
  const count = numericField(value);
  if (count !== undefined && Number.isSafeInteger(count) && count >= 0) return count;
}

export function antigravityUsageFields(row: Record<string, unknown>) {
  const usage = object(row.usage);
  return {
    freshInput: antigravityTokenCount(row.input_tokens ?? usage?.input_tokens),
    cacheRead: antigravityTokenCount(row.cache_read_tokens ?? usage?.cache_read_tokens),
    output: antigravityTokenCount(row.output_tokens ?? usage?.output_tokens),
  };
}

export function antigravityModel(row: Record<string, unknown>): { model: string; effort?: string } | undefined {
  const primary = typeof row.model === 'string' ? row.model.trim() : '';
  const model = primary || (typeof row.model_name === 'string' ? row.model_name.trim() : '');
  if (!model) return;
  const suffix = /(?:-tiered)?-(minimal|low|medium|high|xhigh)$|(-tiered)$/i.exec(model);
  if (!suffix || suffix.index === 0) return { model };
  return { model: model.slice(0, suffix.index), ...(suffix[1] && { effort: suffix[1].toLowerCase() }) };
}
