import { createHmac } from 'node:crypto';

export const claudeUsageIdentityNamespace = 'Claude analytics usage identities';
export const maxClaudeTranscriptFiles = 16_384;

export function claudeUsageHandle(namespace: string, kind: string, value: string): string {
  return createHmac('sha256', namespace).update(kind).update('\0').update(value).digest('hex').slice(0, 32);
}
