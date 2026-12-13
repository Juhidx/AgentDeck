import { AgentEvent } from '../../shared/events';
import { defaultHookBeatRegistry, GroupedHookProvider, HookProvider } from './beat-handlers';

export type { GroupedHookProvider, HookProvider };

export function isHookProvider(input: unknown): input is HookProvider {
  return typeof input === 'string' && defaultHookBeatRegistry.has(input);
}

export function normalizeHook(provider: HookProvider, name: string, input: unknown): AgentEvent | undefined {
  return defaultHookBeatRegistry.get(provider).normalizeEvent(name, input);
}
