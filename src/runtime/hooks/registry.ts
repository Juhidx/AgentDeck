import { RuntimeError } from '../files';
import { HookProvider, HookProviderAdapter } from './adapter';
import { AntigravityHookAdapter } from './antigravity';
import { ClaudeHookAdapter } from './claude';
import { CodexHookAdapter } from './codex';
import { CursorHookAdapter } from './cursor';
import { KimiHookAdapter } from './kimi';

/**
 * Polymorphic registry mapping provider identifiers to their hook adapter instances.
 */
export class HookProviderRegistry {
  private readonly adapters = new Map<string, HookProviderAdapter>();

  constructor(adapters: Iterable<HookProviderAdapter> = []) {
    for (const adapter of adapters) {
      this.register(adapter);
    }
  }

  register(adapter: HookProviderAdapter): this {
    if (this.adapters.has(adapter.provider)) {
      throw new RuntimeError(`Hook provider adapter is already registered: ${adapter.provider}.`);
    }
    this.adapters.set(adapter.provider, adapter);
    return this;
  }

  has(provider: string): provider is HookProvider {
    return this.adapters.has(provider);
  }

  find(provider: string): HookProviderAdapter | undefined {
    return this.adapters.get(provider);
  }

  get(provider: HookProvider): HookProviderAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) throw new RuntimeError(`Unsupported hook provider: ${provider}.`);
    return adapter;
  }

  list(): readonly HookProviderAdapter[] {
    return [...this.adapters.values()];
  }
}

export function createDefaultHookRegistry(): HookProviderRegistry {
  return new HookProviderRegistry([
    new CodexHookAdapter(),
    new ClaudeHookAdapter(),
    new AntigravityHookAdapter(),
    new CursorHookAdapter(),
    new KimiHookAdapter(),
  ]);
}

export const defaultHookRegistry = createDefaultHookRegistry();
