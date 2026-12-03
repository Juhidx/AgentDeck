import { errorCode, RuntimeError } from '../runtime/files';
import { redactCredentials } from '../runtime/private-text';
import { FeedbackScope, UiFeedback } from '../shared/rpc';

export function errorFeedback<Scope extends FeedbackScope>(scope: Scope, fallback: string, error?: unknown): UiFeedback<Scope> {
  const code = errorCode(error);
  const detail = error instanceof RuntimeError ? safeDetail(error.message) : undefined;
  return {
    type: 'ui:feedback', scope, level: 'error', message: detail ? `${fallback} ${detail}` : fallback,
    ...(code && /^[A-Z][A-Z0-9_]{1,31}$/.test(code) && { code }),
  };
}

function safeDetail(message: string): string | undefined {
  // Paths and raw provider output can contain private workspace or credential data.
  if (!message || message.length > 240 || /[\\/\p{Cc}\p{Cf}]/u.test(message)) return;
  return redactCredentials(message).replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]');
}
