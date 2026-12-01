import { AgentEvent } from '../../shared/events';
import { GroupedHookProvider, HookProvider } from './adapter';
import { defaultHookRegistry } from './registry';

export type { GroupedHookProvider, HookProvider };

export function isHookProvider(input: unknown): input is HookProvider {
  return typeof input === 'string' && defaultHookRegistry.has(input);
}

export function normalizeHook(provider: HookProvider, name: string, input: unknown): AgentEvent | undefined {
  return defaultHookRegistry.get(provider).normalizeEvent(name, input);
}
