import { join } from 'node:path';
import { CodexQuotaSnapshot, CodexConversationContext, quotaReadErrorCode } from '../shared/quotas';
import { errorCode } from './files';
import { codexHome } from './paths';
import { readCodexContextConfig, readCodexRollout, recentCodexRolloutCandidates } from './sources/codex-source';

const rolloutReadConcurrency = 4;

type QuotaReading = Extract<CodexQuotaSnapshot, { status: 'available' }>;

export async function readCodexQuotas(home = codexHome()): Promise<CodexQuotaSnapshot> {
  let newest: QuotaReading | undefined;
  const contexts: CodexConversationContext[] = [];
  let unreadable = false;
  let code: string | undefined;

  try {
    const [config, candidates] = await Promise.all([
      readCodexContextConfig(home),
      recentCodexRolloutCandidates(join(home, 'sessions')),
    ]);
    for (let offset = 0; offset < candidates.length; offset += rolloutReadConcurrency) {
      const batch = await Promise.all(candidates.slice(offset, offset + rolloutReadConcurrency).map(async candidate => {
        try {
          return { reading: await readCodexRollout(candidate.path, config, candidate.stamp) };
        } catch (error) {
          return { error };
        }
      }));
      for (const item of batch) {
        if ('error' in item) {
          const errno = errorCode(item.error);
          unreadable ||= errno !== 'ENOENT';
          code ??= quotaReadErrorCode(errno);
          continue;
        }
        const { quota, context } = item.reading;
        if (quota && (!newest || quota.observedAt >= newest.observedAt)) newest = quota;
        if (context) contexts.push(context);
      }
    }
  } catch (error) {
    unreadable = true;
    code ??= quotaReadErrorCode(errorCode(error));
  }

  const ranked = contexts.sort((left, right) => right.observedAt.localeCompare(left.observedAt));
  const active = ranked[0];
  if (!active) return newest ?? (unreadable
    ? { provider: 'codex', status: 'unreadable', ...(code && { code }) }
    : { provider: 'codex', status: 'no-data' });
  const seen = new Set<string>();
  const conversations = ranked.filter(context => {
    if (seen.has(context.sessionId)) return false;
    seen.add(context.sessionId);
    return true;
  }).slice(0, 10);
  return { ...(newest ?? { provider: 'codex', status: 'available', observedAt: active.observedAt, windows: [] }), context: { active, conversations } };
}
