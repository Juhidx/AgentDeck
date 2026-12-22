import type { ContextModelDetails } from '../shared/quotas';

const privateKey = /-----BEGIN [\w ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY(?: BLOCK)?-----|$)/gi;
const clippedPrivateKey = /^[\s\S]*?-----END [\w ]*PRIVATE KEY(?: BLOCK)?-----/i;
const credential = /\b(?:sk-[\w-]{10,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{20,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|AIza[\w-]{30,}|A[KS]IA[A-Z\d]{16}|xox[a-z]-[\w-]{12,}|npm_[\w]{12,}|glpat-[\w-]{12,}|hf_[\w]{12,})/gi;
const bearer = /\bBearer\s+([\w.~+/=-]{12,})/gi;
const basic = /\bBasic[ \t]+([a-z\d+/]{2,}={0,2})(?![a-z\d+/=])/gi;
const urlCredentials = /\b(https?:\/\/)[^:/?#@\s]+:[^/?#@\s]*@/gi;

export function redactCredentials(text: string, { clippedStart = false } = {}): string {
  const withoutKeys = text.replace(privateKey, '[redacted]');
  const content = clippedStart ? withoutKeys.replace(clippedPrivateKey, '[redacted]') : withoutKeys;
  return content.replace(bearer, (match, token: string) =>
    token.length >= 24 || /[^a-z]/i.test(token) ? '[redacted]' : match)
    .replace(basic, (match, token: string) => Buffer.from(token, 'base64').includes(':') ? '[redacted]' : match)
    .replace(urlCredentials, '$1[redacted]@')
    .replace(credential, '[redacted]');
}

export function safeAccountLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const clean = value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]');
  if (clean && Array.from(clean).length <= 80 && redactCredentials(clean) === clean) return clean;
}

export function contextModelLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const model = value.trim();
  if (/^[\p{L}\p{N}][\p{L}\p{N} ._()+:-]{0,79}$/u.test(model) && redactCredentials(model) === model) return model;
}

export function contextModelDetails(modelValue: unknown, effort: unknown): ContextModelDetails {
  const model = contextModelLabel(modelValue);
  const reasoningEffort = typeof effort === 'string' &&
    /^(?:none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/.test(effort) ? effort : undefined;
  return { ...(model && { model }), ...(reasoningEffort && { reasoningEffort }) };
}

const namedSecret = /(\b(?:[a-z][a-z0-9]*[_-])*(?:api[_-]?key|access[_-]?token|password|client[_-]?secret)["']?\s*[:=]\s*)(?:"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'|[^\s,;"']+)/gi;

export function redactPrompt(text: string, clippedStart = false): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}]/gu, char => char === '\n' || char === '\t' ? char : '');
  return redactCredentials(clean, { clippedStart }).replace(namedSecret, '$1[redacted]');
}
