import { alertCategory } from '../../shared/alerts';
import { storeEvent } from '../event-store';
import { readStdinJson } from '../input';
import { cursorHookOutput } from './cursor';
import { normalizeHook, HookProvider } from './events';

export async function dispatchHook(provider: HookProvider, eventName: string): Promise<void> {
  // Codex's stop hooks require neutral JSON even when the event could not be recorded.
  if (provider === 'codex' && (eventName === 'Stop' || eventName === 'SubagentStop')) {
    process.stdout.write('{}\n');
  }
  if (provider === 'cursor') {
    const output = cursorHookOutput(eventName);
    if (output) process.stdout.write(`${output}\n`);
  }
  try {
    const event = normalizeHook(provider, eventName, await readStdinJson());
    if (!event) return;
    await storeEvent(event);
    if (!alertCategory(event.kind)) return;
    const { routeAgentEvent } = require('../alerts/router') as typeof import('../alerts/router');
    const alert = await routeAgentEvent(event);
    if (alert?.delivery === 'queued') {
      const { queueDesktopAlert } = require('../alerts/desktop') as typeof import('../alerts/desktop');
      queueDesktopAlert(alert.id);
    }
  } catch {
    // Observation failures must leave the normal provider flow usable.
  }
}
