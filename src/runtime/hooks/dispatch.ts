import { alertCategory } from '../../shared/alerts';
import { AgentEvent } from '../../shared/events';
import { storeEvent } from '../event-store';
import { readStdinJson } from '../input';
import { HookProvider } from './adapter';
import { defaultHookRegistry, HookProviderRegistry } from './registry';

export interface HookDispatcherDependencies {
  writeStdout?: (text: string) => void;
  readInput?: () => Promise<unknown>;
  store?: (event: AgentEvent) => Promise<void>;
  notify?: (event: AgentEvent) => Promise<void>;
}

/**
 * Polymorphically dispatches incoming provider hook invocations while enforcing
 * each adapter's neutral stdout contract before reading stdin.
 */
export class HookDispatcher {
  private readonly writeStdout: (text: string) => void;
  private readonly readInput: () => Promise<unknown>;
  private readonly store: (event: AgentEvent) => Promise<void>;
  private readonly notify: (event: AgentEvent) => Promise<void>;

  constructor(
    private readonly registry: HookProviderRegistry = defaultHookRegistry,
    dependencies: HookDispatcherDependencies = {},
  ) {
    this.writeStdout = dependencies.writeStdout ?? (text => { process.stdout.write(text); });
    this.readInput = dependencies.readInput ?? readStdinJson;
    this.store = dependencies.store ?? storeEvent;
    this.notify = dependencies.notify ?? (event => this.routeAndQueueAlert(event));
  }

  async dispatch(provider: HookProvider, eventName: string): Promise<void> {
    const adapter = this.registry.get(provider);
    const response = adapter.stdoutResponse(eventName);
    if (response !== undefined) this.writeStdout(`${response}\n`);

    try {
      const event = adapter.normalizeEvent(eventName, await this.readInput());
      if (!event) return;
      await this.store(event);
      if (!alertCategory(event.kind)) return;
      await this.notify(event);
    } catch {
      // Observation failures must leave the normal provider flow usable.
    }
  }

  private async routeAndQueueAlert(event: AgentEvent): Promise<void> {
    // Lazy-load alert routing/delivery so non-alert beat hooks stay fast.
    const { routeAgentEvent } = require('../alerts/router') as typeof import('../alerts/router');
    const alert = await routeAgentEvent(event);
    if (alert?.delivery === 'queued') {
      const { queueDesktopAlert } = require('../alerts/desktop') as typeof import('../alerts/desktop');
      await queueDesktopAlert(alert.id);
    }
  }
}

export const defaultHookDispatcher = new HookDispatcher();

export async function dispatchHook(provider: HookProvider, eventName: string): Promise<void> {
  return defaultHookDispatcher.dispatch(provider, eventName);
}
