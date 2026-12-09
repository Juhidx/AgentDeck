import { RuntimeError } from '../files';
import { HookProvider, HookProviderAdapter } from './adapter';

/**
 * Polymorphic registry mapping provider identifiers to their hook adapter instances.
 */
export class HookProviderRegistry {
  private readonly adapters = new Map<string, () => HookProviderAdapter>();

  constructor(adapters: Iterable<HookProviderAdapter> = []) {
    for (const adapter of adapters) {
      this.register(adapter);
    }
  }

  register(adapter: HookProviderAdapter): this {
    return this.registerFactory(adapter.provider, () => adapter);
  }

  registerFactory(provider: HookProvider, create: () => HookProviderAdapter): this {
    if (this.adapters.has(provider)) {
      throw new RuntimeError(`Hook provider adapter is already registered: ${provider}.`);
    }
    let adapter: HookProviderAdapter | undefined;
    this.adapters.set(provider, () => adapter ??= create());
    return this;
  }

  has(provider: string): provider is HookProvider {
    return this.adapters.has(provider);
  }

  find(provider: string): HookProviderAdapter | undefined {
    return this.adapters.get(provider)?.();
  }

  get(provider: HookProvider): HookProviderAdapter {
    const adapter = this.find(provider);
    if (!adapter) throw new RuntimeError(`Unsupported hook provider: ${provider}.`);
    return adapter;
  }

  list(): readonly HookProviderAdapter[] {
    return Array.from(this.adapters.values(), create => create());
  }
}

export function createDefaultHookRegistry(): HookProviderRegistry {
  // Each invocation is a new process. Load only the emitting provider for a beat.
  return new HookProviderRegistry()
    .registerFactory('codex', () => {
      const { CodexHookAdapter } = require('./codex') as typeof import('./codex');
      return new CodexHookAdapter();
    })
    .registerFactory('claude', () => {
      const { ClaudeHookAdapter } = require('./claude') as typeof import('./claude');
      return new ClaudeHookAdapter();
    })
    .registerFactory('antigravity', () => {
      const { AntigravityHookAdapter } = require('./antigravity') as typeof import('./antigravity');
      return new AntigravityHookAdapter();
    })
    .registerFactory('cursor', () => {
      const { CursorHookAdapter } = require('./cursor') as typeof import('./cursor');
      return new CursorHookAdapter();
    })
    .registerFactory('kimi', () => {
      const { KimiHookAdapter } = require('./kimi') as typeof import('./kimi');
      return new KimiHookAdapter();
    });
}

export const defaultHookRegistry = createDefaultHookRegistry();
