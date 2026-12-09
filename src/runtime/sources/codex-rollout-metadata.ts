import { eventIdentifier } from '../../shared/events';
import { object } from '../../shared/validation';

export function codexSubagentParent(meta: Record<string, unknown> | undefined): string | undefined {
  const subagent = object(object(meta?.source)?.subagent);
  const spawn = object(subagent?.thread_spawn);
  return eventIdentifier(spawn?.parent_thread_id) ??
    (meta?.thread_source === 'subagent' ? eventIdentifier(meta.parent_thread_id) : undefined);
}
