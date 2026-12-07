import type { RelayProvider } from '../../../shared/relay';
import { RuntimeError } from '../../files';
import type { RelayProviderAdapter } from './adapter';
import { AgyRelayAdapter } from './agy';
import { ClaudeRelayAdapter } from './claude';
import { CodexRelayAdapter } from './codex';
import { CopilotRelayAdapter } from './copilot';
import { KimiRelayAdapter } from './kimi';

export class RelayAdapterRegistry {
  private readonly adapters = new Map<RelayProvider, RelayProviderAdapter>();

  constructor(adapters: Iterable<RelayProviderAdapter>) {
    for (const adapter of adapters) {
      if (this.adapters.has(adapter.provider)) {
        throw new RuntimeError(`Relay provider adapter is already registered: ${adapter.provider}.`);
      }
      this.adapters.set(adapter.provider, adapter);
    }
  }

  get(provider: RelayProvider): RelayProviderAdapter | undefined {
    return this.adapters.get(provider);
  }

  async forExecution(provider: RelayProvider): Promise<RelayProviderAdapter | undefined> {
    const adapter = this.get(provider);
    return await adapter?.isEnabled?.() === false ? undefined : adapter;
  }
}

export const defaultRelayAdapters = new RelayAdapterRegistry([
  new CodexRelayAdapter(),
  new ClaudeRelayAdapter(),
  new AgyRelayAdapter(),
  new CopilotRelayAdapter(),
  new KimiRelayAdapter(),
]);
