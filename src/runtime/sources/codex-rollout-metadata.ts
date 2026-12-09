import type { AnalyticsSessionRole } from '../../shared/analytics';
import { eventIdentifier } from '../../shared/events';
import { object } from '../../shared/validation';

export function codexSubagentParent(meta: Record<string, unknown> | undefined): string | undefined {
  const subagent = object(object(meta?.source)?.subagent);
  const spawn = object(subagent?.thread_spawn);
  return eventIdentifier(spawn?.parent_thread_id) ??
    (meta?.thread_source === 'subagent' ? eventIdentifier(meta.parent_thread_id) : undefined);
}

export function codexSessionRole(meta: Record<string, unknown> | undefined): AnalyticsSessionRole {
  const source = object(meta?.source);
  const subagent = source?.subagent;
  if (meta?.thread_source === 'guardian_review' || source?.internal === 'guardian' || object(subagent)?.other === 'guardian') {
    return 'approval-reviewer';
  }
  if (meta?.thread_source === 'subagent' || typeof subagent === 'string' || object(subagent)) return 'subagent';
  if (meta?.thread_source === 'user') return 'root';
  return typeof meta?.source === 'string' && ['cli', 'vscode', 'exec', 'mcp', 'app_server'].includes(meta.source) ? 'root' : 'unknown';
}
