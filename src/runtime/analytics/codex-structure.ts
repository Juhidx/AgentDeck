import type { CodexStructureResume } from '../../shared/analytics';
import { eventIdentifier } from '../../shared/events';

export type CodexStructureKind = 'tool' | 'patch' | 'compaction';

export interface CodexStructureRecord {
  kind: CodexStructureKind;
  observedAt: string;
  inherited?: true;
  afterPatch?: true;
}

export function rolloutActivityKind(type: unknown, payload: Record<string, unknown>): CodexStructureKind | undefined {
  if (type === 'compacted') return 'compaction';
  if (type !== 'response_item') return;
  switch (payload.type) {
    case 'function_call': case 'custom_tool_call':
      return payload.name === 'apply_patch' && !payload.namespace ? 'patch' : 'tool';
    case 'local_shell_call': case 'web_search_call': case 'image_generation_call': case 'tool_search_call':
      return 'tool';
  }
}

export function rolloutCallId(payload: Record<string, unknown>): string | undefined {
  return eventIdentifier(payload.call_id) ?? eventIdentifier(payload.id);
}

export class CodexStructureCounter {
  private readonly callKeys: Set<string>;
  private patchSeen: boolean;
  private lastActiveAt: string | undefined;

  constructor(previous: CodexStructureResume = {}) {
    this.callKeys = new Set(previous.recentCallKeys);
    this.patchSeen = !!previous.patchSeen;
    this.lastActiveAt = previous.lastActiveAt;
  }

  resetTurn(): void {
    this.patchSeen = false;
  }

  observeActivity(observedAt: string): void {
    if (!this.lastActiveAt || observedAt > this.lastActiveAt) this.lastActiveAt = observedAt;
  }

  record(kind: CodexStructureKind, observedAt: string, inherited: boolean, callKey?: string): CodexStructureRecord | undefined {
    if (callKey && this.callKeys.has(callKey)) return;
    if (callKey) {
      this.callKeys.add(callKey);
      const oldest = this.callKeys.values().next().value;
      if (oldest && this.callKeys.size > 32) this.callKeys.delete(oldest);
    }
    if (!inherited) this.observeActivity(observedAt);
    if (kind === 'patch') this.patchSeen = true;
    return { kind, observedAt, ...(inherited && { inherited: true }), ...(kind === 'tool' && this.patchSeen && { afterPatch: true }) };
  }

  state(): CodexStructureResume {
    return {
      ...(this.patchSeen && { patchSeen: true }),
      ...(this.callKeys.size > 0 && { recentCallKeys: [...this.callKeys] }),
      ...(this.lastActiveAt && { lastActiveAt: this.lastActiveAt }),
    };
  }
}
