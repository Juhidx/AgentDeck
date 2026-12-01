import { join } from 'node:path';
import { CodexQuotaSnapshot, CodexConversationContext } from '../shared/quotas';
import { errorCode } from './files';
import { codexHome } from './paths';
import { readCodexRollout, recentCodexRollouts } from './sources/codex-source';

type QuotaReading = Extract<CodexQuotaSnapshot, { status: 'available' }>;

export async function readCodexQuotas(home = codexHome()): Promise<CodexQuotaSnapshot> {
  let newest: QuotaReading | undefined;
  const contexts: CodexConversationContext[] = [];
  let unreadable = false;

  try {
    for (const path of await recentCodexRollouts(join(home, 'sessions'))) {
      try {
        const { quota, context } = await readCodexRollout(path);
        if (quota && (!newest || quota.observedAt >= newest.observedAt)) newest = quota;
        if (context) contexts.push(context);
      } catch (error) {
        unreadable ||= errorCode(error) !== 'ENOENT';
      }
    }
  } catch {
    unreadable = true;
  }

  const ranked = contexts.sort((left, right) => right.observedAt.localeCompare(left.observedAt));
  const active = ranked[0];
  if (!active) return newest ?? { provider: 'codex', status: unreadable ? 'unreadable' : 'no-data' };
  const seen = new Set<string>();
  const conversations = ranked.filter(context => {
    if (seen.has(context.sessionId)) return false;
    seen.add(context.sessionId);
    return true;
  }).slice(0, 10);
  return { ...(newest ?? { provider: 'codex', status: 'available', observedAt: active.observedAt, windows: [] }), context: { active, conversations } };
}
