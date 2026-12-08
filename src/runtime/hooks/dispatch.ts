import { alertCategory } from '../../shared/alerts';
import { AgentEvent, relayJobIdentifier } from '../../shared/events';
import { recordBackgroundFailure } from '../background-diagnostics';
import { storeEvent } from '../event-store';
import { readStdinJson } from '../input';
import { agentDeckHome } from '../paths';
import { HookProvider } from './adapter';
import { isHookProvider } from './events';
import { defaultHookRegistry, HookProviderRegistry } from './registry';

export interface HookDispatcherDependencies {
  env?: NodeJS.ProcessEnv;
  writeStdout?: (text: string) => void;
  readInput?: (timeoutMs: number) => Promise<unknown>;
  store?: (event: AgentEvent) => Promise<void>;
  notify?: (event: AgentEvent) => Promise<void>;
}

/**
 * Polymorphically dispatches incoming provider hook invocations while enforcing
 * each adapter's neutral stdout contract before reading stdin.
 */
export class HookDispatcher {
  private readonly env: NodeJS.ProcessEnv;
  private readonly writeStdout: (text: string) => void;
  private readonly readInput: (timeoutMs: number) => Promise<unknown>;
  private readonly store: (event: AgentEvent) => Promise<void>;
  private readonly notify: (event: AgentEvent) => Promise<void>;

  constructor(
    private readonly registry: HookProviderRegistry = defaultHookRegistry,
    dependencies: HookDispatcherDependencies = {},
  ) {
    this.env = dependencies.env ?? process.env;
    this.writeStdout = dependencies.writeStdout ?? (text => { process.stdout.write(text); });
    this.readInput = dependencies.readInput ?? (timeoutMs => readStdinJson(undefined, timeoutMs));
    this.store = dependencies.store ?? storeEvent;
    this.notify = dependencies.notify ?? (event => this.routeAndQueueAlert(event));
  }

  async dispatch(provider: HookProvider, eventName: string): Promise<void> {
    const adapter = this.registry.get(provider);
    const response = adapter.stdoutResponse(eventName);
    if (response !== undefined) this.writeStdout(`${response}\n`);

    try {
      const input = await this.readInput(adapter.inputTimeoutMs(eventName));
      const normalized = adapter.normalizeEvent(eventName, input);
      if (!normalized) return;
      const event = await adapter.resolveEvent(normalized, input);
      const relayJobId = relayJobIdentifier(this.env.AGENTDECK_RELAY_JOB_ID);
      if (relayJobId && !event.parentSessionId) event.relayJobId = relayJobId;
      await this.store(event);
      if (!alertCategory(event.kind)) return;
      const { projectLabel: _projectLabel, accountLabel: _accountLabel, relayJobId: _relayJobId, ...activity } = event;
      await this.notify(activity);
    } catch (error) {
      await recordBackgroundFailure({ component: 'hook', provider }, error, agentDeckHome(this.env));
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

export async function dispatchHook(provider: string, eventName: string): Promise<void> {
  // An older runtime can receive hooks installed by a newer version.
  if (eventName && isHookProvider(provider)) {
    await defaultHookDispatcher.dispatch(provider, eventName);
  }
}
