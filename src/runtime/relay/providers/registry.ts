import type { RelayProvider } from '../../../shared/relay';
import { RuntimeError } from '../../files';
import type { RelayProviderAdapter } from './adapter';
import { ClaudeRelayAdapter } from './claude';
import { CodexRelayAdapter } from './codex';
import { CopilotRelayAdapter } from './copilot';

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
}

export const defaultRelayAdapters = new RelayAdapterRegistry([
  new CodexRelayAdapter(),
  new ClaudeRelayAdapter(),
  new CopilotRelayAdapter(),
]);
